/**
 * `pnpm eval run` — drives the real-model evaluation pipeline over the
 * sample books and writes `report.json` (plus quality-artifact copies) into
 * the output directory.
 *
 * Usage:
 *   pnpm eval run --label L --out DIR --samples a,b,c --chapters N \
 *     --stages preview,synthesis,writing,review,art \
 *     [--source-chapters N] --image-cap N --token-cap N
 *
 * This is the only sanctioned way to call paid models: credentials are read
 * once from the relay env file, never written to disk or logs, and the hard
 * caps of spec §5 are enforced before anything runs.
 */
import { execFileSync } from 'node:child_process'
import { runSample, type SampleRunResult } from './lib/driver'
import {
	EVAL_HARD_IMAGE_CAP,
	EVAL_HARD_TOKEN_CAP,
	type EvalBudget,
	readSampleSpend,
	remainingRunBudget,
	validateRunBudget,
} from './lib/driver-budget'
import { loadRelayCredentials } from './lib/driver-env'
import { resolveSamples } from './lib/driver-samples'
import { EVAL_SLOT_MODELS, requireWhitelistedModels } from './lib/models'
import { collectMetrics } from './metrics'
import { EVAL_STAGES, type EvalStage } from './types'

type CliOptions = {
	label: string
	out: string
	samples: string[]
	chapters: number
	stages: EvalStage[]
	sourceChapters?: number
	budget: EvalBudget
	/** `--baseline`: marks the report as the unmodified-baseline run. */
	baseline: boolean
}

const usageText =
	'Usage: pnpm eval run --label L --out DIR --samples a,b,c --chapters N ' +
	'--stages preview,synthesis,writing,review,art [--source-chapters N] ' +
	'--image-cap N --token-cap N [--baseline]'

function usage(): never {
	throw new Error(usageText)
}

function parseArgs(argv: readonly string[]): CliOptions {
	const values = new Map<string, string>()
	const flags = new Set<string>()
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		if (!arg.startsWith('--')) usage()
		const key = arg.slice(2)
		if (key === 'baseline') {
			flags.add(key)
			continue
		}
		const value = argv[++i]
		if (value === undefined || value.startsWith('--')) usage()
		values.set(key, value)
	}
	const required = [
		'label',
		'out',
		'samples',
		'chapters',
		'stages',
		'image-cap',
		'token-cap',
	]
	for (const key of required) if (!values.has(key)) usage()
	const stages = (values.get('stages') ?? '').split(',').map((stage) => {
		const trimmed = stage.trim()
		if (!(EVAL_STAGES as readonly string[]).includes(trimmed))
			throw new Error(
				`Unknown stage "${trimmed}". Valid stages: ${EVAL_STAGES.join(', ')}`,
			)
		return trimmed as EvalStage
	})
	if (!stages.length) usage()
	const chapters = Number(values.get('chapters'))
	if (!Number.isSafeInteger(chapters) || chapters < 1)
		throw new Error('--chapters must be a positive integer')
	const sourceChaptersRaw = values.get('source-chapters')
	const sourceChapters =
		sourceChaptersRaw === undefined ? undefined : Number(sourceChaptersRaw)
	if (
		sourceChapters !== undefined &&
		(!Number.isSafeInteger(sourceChapters) || sourceChapters < 1)
	)
		throw new Error('--source-chapters must be a positive integer')
	const budget = validateRunBudget({
		tokenCap: Number(values.get('token-cap')),
		imageCap: Number(values.get('image-cap')),
	})
	return {
		label: values.get('label') as string,
		out: values.get('out') as string,
		samples: (values.get('samples') as string)
			.split(',')
			.map((id) => id.trim())
			.filter(Boolean),
		chapters,
		stages,
		sourceChapters,
		budget,
		baseline: flags.has('baseline'),
	}
}

function currentCommit(): string | null {
	return (
		execFileSync('git', ['rev-parse', 'HEAD'], {
			cwd: new URL('../..', import.meta.url).pathname,
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'ignore'],
		}).trim() || null
	)
}

export async function main(argv: readonly string[]): Promise<void> {
	if (argv.includes('--help') || argv.includes('-h')) {
		console.log(usageText)
		return
	}
	// Startup invariant: every slot model the run can possibly configure must
	// be whitelisted before a single paid request is even possible. This
	// throws — and the process exits non-zero — when the assignment drifts.
	requireWhitelistedModels(
		Object.values(EVAL_SLOT_MODELS),
		'eval run startup validation',
	)
	const cli = parseArgs(argv)
	console.log(
		`eval run "${cli.label}": ${cli.samples.length} sample(s), ` +
			`${cli.chapters} chapter(s), stages=${cli.stages.join(',')}, ` +
			`caps: ${cli.budget.tokenCap} tokens / ${cli.budget.imageCap} images ` +
			`(hard limits ${EVAL_HARD_TOKEN_CAP}/${EVAL_HARD_IMAGE_CAP})`,
	)
	const startedAt = new Date().toISOString()
	const relay = await loadRelayCredentials()
	const samples = await resolveSamples(cli.samples)
	const results: SampleRunResult[] = []
	const failures: { sampleId: string; error: string }[] = []
	const spent = { tokens: 0, images: 0 }
	for (const sample of samples) {
		try {
			const runBudget = remainingRunBudget(cli.budget, spent, {
				runId: 'eval',
			})
			const result = await runSample(sample, {
				chapters: cli.chapters,
				stages: cli.stages,
				budget: cli.budget,
				runBudget,
				relay,
				sourceChapters: cli.sourceChapters,
				log: (line) => console.log(`  ${line}`),
			})
			const sampleSpend = readSampleSpend(result.projectDir, 'eval')
			spent.tokens += sampleSpend.tokens
			spent.images += sampleSpend.images
			results.push(result)
		} catch (error) {
			// A driver-level crash on one sample must not kill the run: the
			// remaining samples still produce their measurements.
			const message = error instanceof Error ? error.message : String(error)
			console.error(`  ${sample.id}: driver crashed — ${message}`)
			failures.push({ sampleId: sample.id, error: message })
		}
	}

	const models = results[0]?.models ?? []
	// The temp project/data dirs hold the config store with the encrypted
	// relay key — they must be scrubbed even when metric collection throws.
	let report: Awaited<ReturnType<typeof collectMetrics>>
	try {
		report = await collectMetrics({
			label: cli.label,
			outDir: cli.out,
			startedAt,
			chaptersPerSample: cli.chapters,
			stagesRequested: cli.stages,
			caps: { tokenCap: cli.budget.tokenCap, imageCap: cli.budget.imageCap },
			models,
			commit: currentCommit(),
			baseline: cli.baseline,
			samples: results.map((result) => result.collect),
			crashed: failures,
		})
	} finally {
		for (const result of results) await result.cleanup()
	}

	const ok = Object.values(report.samples).filter(
		(sample) => sample.status === 'ok',
	).length
	const partial = Object.values(report.samples).filter(
		(sample) => sample.status === 'partial',
	).length
	console.log(
		`eval run "${cli.label}" done: ${ok} ok, ${partial} partial, ` +
			`${failures.length} crashed — report at ${cli.out}/report.json`,
	)
	// The report is written before any non-zero exit: a crashed sample must
	// never be invisible, but it must also never look like a successful run.
	if (!results.length) {
		throw new Error(
			`every sample failed before producing anything: ${failures
				.map((failure) => `${failure.sampleId}: ${failure.error}`)
				.join('; ')}`,
		)
	}
	if (failures.length) {
		throw new Error(
			`${failures.length} sample(s) crashed: ${failures
				.map((failure) => `${failure.sampleId}: ${failure.error}`)
				.join('; ')}`,
		)
	}
}

if (process.argv[1] === import.meta.filename) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(error instanceof Error ? error.message : String(error))
		process.exitCode = 1
	})
}
