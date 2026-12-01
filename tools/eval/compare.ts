/**
 * `pnpm eval compare <dirA> <dirB> [--out DIR] [--no-judge] [--seed N]`
 *
 * Compares two eval run output directories: metric diff tables per
 * sample/stage/chapter, pairwise screenplay judging (primary devin-swe-2-1,
 * secondary gemini-3.8-flash; both judge every pair with randomized,
 * swapped-order double trials, agreement reported), and bible recall
 * restricted to entries appearing in the sampled chapters. Writes
 * compare.json and compare.md into the output directory.
 *
 * Self-compare (`compare X X`) is the smoke test: metrics diff to zero and
 * no paid judge call is made — every pair is a tie by construction.
 *
 * Credentials for the judge come read-only from the environment; the
 * harness loads them with `set -a; source .env.local; set +a` before
 * invoking this CLI. They are never written to disk or logged.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BiblePatch, GlossaryPatch } from '@novelive/format/model'
import type { JudgeSet } from './lib/compare-judge'
import {
	createRelayJudge,
	JUDGE_ROLE_MODELS,
	judgeConnection,
} from './lib/compare-judge-relay'
import { renderCompareMarkdown } from './lib/compare-md'
import {
	type CompareOptions,
	type CompareReport,
	compareCore,
	readCompareInput,
} from './lib/compare-orchestrate'
import { loadRelayCredentials } from './lib/driver-env'
import { requireWhitelistedModels } from './lib/models'
import type { SampleDefinition } from './types'

type CliArgs = {
	dirA: string
	dirB: string
	outDir: string
	noJudge: boolean
	seed: number
}

const usageText =
	'Usage: pnpm eval compare <dirA> <dirB> [--out DIR] [--no-judge] [--seed N]'

export function parseCompareArgs(argv: readonly string[]): CliArgs {
	const positional: string[] = []
	let outDir: string | undefined
	let noJudge = false
	let seed = 1
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		if (arg === '--out') {
			outDir = argv[++i]
			if (!outDir) throw new Error('--out requires a directory')
		} else if (arg === '--no-judge') {
			noJudge = true
		} else if (arg === '--seed') {
			const value = argv[++i]
			if (!value || !/^\d+$/.test(value))
				throw new Error('--seed requires a non-negative integer')
			seed = Number(value)
		} else if (arg.startsWith('--')) {
			throw new Error(`Unknown option: ${arg}`)
		} else {
			positional.push(arg)
		}
	}
	if (positional.length !== 2) throw new Error(usageText)
	const [dirA, dirB] = positional
	return {
		dirA,
		dirB,
		outDir: outDir ?? join(dirB, 'compare'),
		noJudge,
		seed,
	}
}

/**
 * Loads tools/eval/samples.json (bare array or envelope shape). The file
 * ships with the repo; a missing or unreadable file is a hard error.
 */
export async function loadSampleDefinitions(
	path: string,
): Promise<SampleDefinition[]> {
	const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
	if (Array.isArray(parsed)) return parsed as SampleDefinition[]
	if (
		parsed !== null &&
		typeof parsed === 'object' &&
		'samples' in parsed &&
		Array.isArray(parsed.samples)
	)
		return parsed.samples as SampleDefinition[]
	return []
}

/**
 * Loads the yesou owner-book consensus as the fixed bible reference, keyed
 * by sample id. The fixture ships with the repo (tests/fixtures/m1a-owner-
 * book); only samples whose source sha256 matches the fixture book get the
 * reference — for now that is the yesou sample, the book the consensus was
 * built from.
 */
export async function loadReferenceBibles(
	repoRoot: string,
	samples: readonly SampleDefinition[],
): Promise<CompareOptions['referenceBibles']> {
	const fixture = join(
		repoRoot,
		'tests/fixtures/m1a-owner-book/whole-runs.json',
	)
	const parsed: unknown = JSON.parse(await readFile(fixture, 'utf8'))
	if (
		parsed === null ||
		typeof parsed !== 'object' ||
		!('runs' in parsed) ||
		!Array.isArray(parsed.runs) ||
		parsed.runs.length === 0
	)
		return {}
	// The consensus reference: union of all repeated whole-run patches. The
	// matching machinery is name/alias-based and order-insensitive, so a
	// merged patch is a sound reference for recall scoring here — recall
	// only needs the entry set, not per-run provenance.
	const biblePatch: BiblePatch = []
	const glossaryPatch: GlossaryPatch = []
	for (const run of parsed.runs as {
		biblePatch?: BiblePatch
		glossaryPatch?: GlossaryPatch
	}[]) {
		biblePatch.push(...(run.biblePatch ?? []))
		glossaryPatch.push(...(run.glossaryPatch ?? []))
	}
	const reference = {
		patch: { biblePatch, glossaryPatch },
		// The owner-book fixture runs seeded 文素臣 as a pre-existing
		// confirmed character before synthesis (see m1a-owner-book.test.ts);
		// their patches reference it with op:'update'. The same seed must go
		// into scoring or those entries can never match.
		existing: [{ id: 'wen-suchen', name: '文素臣', aliases: ['文白'] }],
	}
	const result: NonNullable<CompareOptions['referenceBibles']> = {}
	for (const sample of samples) {
		// The owner-book fixture covers 野叟曝言 volume 1 (ch0001–ch0007).
		// Other samples have no fixed reference; they use baseline-as-reference.
		if (sample.id === 'yesou') result[sample.id] = reference
	}
	return result
}

export type CompareRunResult = {
	report: CompareReport
	jsonPath: string
	markdownPath: string
}

/**
 * Full compare run: reads inputs, runs the core comparison, writes
 * compare.json and compare.md. `judge` injectable for tests; when undefined
 * and judging is required, the relay judge is constructed from env
 * credentials.
 */
export async function runCompare(
	args: CliArgs,
	options: {
		judges?: JudgeSet
		repoRoot?: string
	} = {},
): Promise<CompareRunResult> {
	const repoRoot =
		options.repoRoot ??
		join(fileURLToPath(new URL('.', import.meta.url)), '..', '..')
	const [inputA, inputB] = await Promise.all([
		readCompareInput(resolve(args.dirA)),
		readCompareInput(resolve(args.dirB)),
	])
	const samples = await loadSampleDefinitions(
		join(repoRoot, 'tools/eval/samples.json'),
	)
	const referenceBibles = await loadReferenceBibles(repoRoot, samples)

	let judges = options.judges
	const selfCompare = resolve(args.dirA) === resolve(args.dirB)
	if (!args.noJudge && !selfCompare && !judges) {
		// Validate before any paid call can happen; refuse otherwise.
		requireWhitelistedModels(Object.values(JUDGE_ROLE_MODELS), 'compare judge')
		// Credentials load read-only from .env.local through the same shared
		// helper the driver uses; the base URL comes back normalized to the
		// relay root (trailing slashes and any trailing /v1 stripped).
		const relay = await loadRelayCredentials()
		judges = {
			primary: {
				model: JUDGE_ROLE_MODELS.primary,
				judge: createRelayJudge(
					judgeConnection('primary', relay.baseUrl, relay.apiKey),
				),
			},
			secondary: {
				model: JUDGE_ROLE_MODELS.secondary,
				judge: createRelayJudge(
					judgeConnection('secondary', relay.baseUrl, relay.apiKey),
				),
			},
		}
	}

	const report = await compareCore(inputA, inputB, {
		noJudge: args.noJudge,
		judges,
		seed: args.seed,
		samples,
		referenceBibles,
	})

	const outDir = resolve(args.outDir)
	await mkdir(outDir, { recursive: true })
	const jsonPath = join(outDir, 'compare.json')
	const markdownPath = join(outDir, 'compare.md')
	await writeFile(jsonPath, `${JSON.stringify(report, null, '\t')}\n`)
	await writeFile(markdownPath, renderCompareMarkdown(report))
	return { report, jsonPath, markdownPath }
}

async function main() {
	const argv = process.argv.slice(2)
	if (argv.includes('--help') || argv.includes('-h')) {
		console.log(usageText)
		return
	}
	try {
		const args = parseCompareArgs(argv)
		const { report, jsonPath, markdownPath } = await runCompare(args)
		console.log(`compare.json → ${jsonPath}`)
		console.log(`compare.md → ${markdownPath}`)
		if (report.pairwise.judged) {
			for (const dimension of report.pairwise.byDimension) {
				for (const role of ['primary', 'secondary'] as const) {
					const aggregate = dimension.byJudge[role]
					console.log(
						`${dimension.dimension} [${role}]: candidate win rate ` +
							`${aggregate.candidateWinRate === null ? '—' : `${(aggregate.candidateWinRate * 100).toFixed(1)}%`} ` +
							`(${aggregate.candidateWins}/${aggregate.ties}/${aggregate.baselineWins}) ` +
							`over ${aggregate.judgedChapters} judged chapter(s)` +
							(aggregate.insufficientEvidence
								? ' — insufficient evidence (below minimum)'
								: '') +
							(aggregate.positionBiasChapters.length
								? ` ⚠ position bias: ${aggregate.positionBiasChapters.join(', ')}`
								: ''),
					)
				}
				console.log(
					`${dimension.dimension}: judge agreement ` +
						`${dimension.agreementRate === null ? '—' : `${(dimension.agreementRate * 100).toFixed(1)}%`}`,
				)
			}
		} else {
			console.log(`pairwise judging skipped: ${report.pairwise.skipped}`)
		}
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error))
		process.exitCode = 1
	}
}

// CLI entry: run when executed directly (pnpm eval compare …), not when
// imported by tests.
if (
	process.argv[1] &&
	fileURLToPath(import.meta.url) === resolve(process.argv[1])
)
	await main()
