/**
 * `pnpm eval merge --label L --out DIR <partDir>…` — merges several
 * per-sample eval run output directories (each produced by `pnpm eval run
 * --samples X --out parts/X`) into one run directory with a single
 * report.json, so interrupted long baseline runs can be executed sample by
 * sample and still compared as one unit.
 *
 * Usage:
 *   pnpm eval merge --label L --out DIR parts/yesou parts/fusheng …
 *
 * Semantics:
 * - every part report must share formatVersion, chaptersPerSample,
 *   stagesRequested, the exact model list and source.commit — a mismatch
 *   means the parts were not run under the same configuration and the
 *   merged report would be meaningless, so the merge refuses;
 * - sample ids must be disjoint across parts;
 * - `samples` is the union of the parts' samples;
 * - `total`, `totalCostUsd` and `wallClockMs` are recomputed from the
 *   merged samples through the same aggregation `collectMetrics` uses for
 *   a single run (mergeTotalMetrics) — counters sum, nullable agent rates
 *   pool their numerator/denominator counts before deriving rates (a
 *   bucket's weight in a pooled rate is its actual denominator, never the
 *   bucket count), wall clocks sum per-sample run times;
 * - caps sum across parts: the merged report represents the union of the
 *   work, and each part was run under its own budget, so the budgets that
 *   were actually in force add up. This is a documented accounting
 *   convention, not a cap that was ever enforced as one budget;
 * - startedAt is the earliest part start, finishedAt the latest part end;
 * - source.baseline is true only when every part is a baseline run;
 * - artifact files referenced by each part report (scripts, previews,
 *   bible copies and manifests, asset registry copies and manifests) are
 *   copied into the merged directory at the same relative paths. Distinct
 *   sample ids can never collide; identical bytes at one path are shared,
 *   different bytes at one path are a hard error;
 * - after writing, every artifact path referenced by the merged report is
 *   verified to exist in the merged directory.
 *
 * Everything here is deterministic and offline: no model calls, ever.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { isFsError } from '../../packages/creator/src/fs-error'
import { mergeOrchestrationMetrics, mergeTotalMetrics } from './metrics'
import type { EvalCaps, EvalReport, QualityArtifacts } from './types'
import { REPORT_FORMAT_VERSION } from './types'

type CliOptions = {
	label: string
	out: string
	parts: string[]
}

const usageText =
	'Usage: pnpm eval merge --label L --out DIR <partDir>…\n' +
	'  each partDir is the output directory of one `pnpm eval run` ' +
	'(must contain report.json plus its artifact copies)'

function usage(): never {
	throw new Error(usageText)
}

function parseArgs(argv: readonly string[]): CliOptions {
	const values = new Map<string, string>()
	const parts: string[] = []
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		if (!arg.startsWith('--')) {
			parts.push(arg)
			continue
		}
		const key = arg.slice(2)
		const value = argv[++i]
		if (value === undefined || value.startsWith('--')) usage()
		values.set(key, value)
	}
	for (const key of ['label', 'out']) if (!values.has(key)) usage()
	if (!parts.length)
		throw new Error('pnpm eval merge needs at least one part directory')
	return {
		label: values.get('label') as string,
		out: values.get('out') as string,
		parts,
	}
}

function fail(message: string): never {
	throw new Error(message)
}

/** Reads and minimally shape-checks one part's report.json. */
async function readPart(dir: string): Promise<EvalReport> {
	let raw: string
	try {
		raw = await readFile(join(dir, 'report.json'), 'utf8')
	} catch (error) {
		// Only a missing report means "not an eval run directory"; every
		// other read failure (permissions, I/O) propagates.
		if (!isFsError(error, 'ENOENT')) throw error
		return fail(`${dir}: missing report.json — not an eval run directory`)
	}
	let report: unknown
	try {
		report = JSON.parse(raw)
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error
		return fail(`${dir}/report.json: invalid JSON — ${error.message}`)
	}
	if (report === null || typeof report !== 'object' || Array.isArray(report))
		return fail(`${dir}/report.json: not a report object`)
	const shape = report as Partial<EvalReport>
	if (shape.formatVersion !== REPORT_FORMAT_VERSION)
		return fail(
			`${dir}: unsupported formatVersion ${String(shape.formatVersion)} ` +
				`(this merge understands ${REPORT_FORMAT_VERSION})`,
		)
	if (
		typeof shape.chaptersPerSample !== 'number' ||
		!Array.isArray(shape.stagesRequested) ||
		!Array.isArray(shape.models) ||
		shape.samples === null ||
		typeof shape.samples !== 'object' ||
		shape.caps === null ||
		typeof shape.caps !== 'object' ||
		shape.source === null ||
		typeof shape.source !== 'object' ||
		typeof shape.startedAt !== 'string' ||
		typeof shape.finishedAt !== 'string' ||
		typeof shape.total !== 'object' ||
		shape.total === null
	)
		return fail(`${dir}/report.json: missing required report fields`)
	return shape as EvalReport
}

/** Validates that every part was run under the same configuration. */
function checkCompatibility(parts: { dir: string; report: EvalReport }[]) {
	const [first, ...rest] = parts
	const reference = first.report
	for (const part of rest) {
		const report = part.report
		if (report.chaptersPerSample !== reference.chaptersPerSample)
			fail(
				`${part.dir}: chaptersPerSample ${report.chaptersPerSample} differs ` +
					`from ${first.dir} (${reference.chaptersPerSample}) — parts must ` +
					'share --chapters',
			)
		if (
			JSON.stringify(report.stagesRequested) !==
			JSON.stringify(reference.stagesRequested)
		)
			fail(
				`${part.dir}: stagesRequested ${JSON.stringify(report.stagesRequested)} ` +
					`differs from ${first.dir} (${JSON.stringify(reference.stagesRequested)}) ` +
					'— parts must share --stages',
			)
		if (JSON.stringify(report.models) !== JSON.stringify(reference.models))
			fail(
				`${part.dir}: model configuration differs from ${first.dir} — ` +
					'parts must have run with identical models',
			)
		if (report.source.commit !== reference.source.commit)
			fail(
				`${part.dir}: source.commit ${String(report.source.commit)} differs ` +
					`from ${first.dir} (${String(reference.source.commit)}) — parts ` +
					'must evaluate the same revision',
			)
	}
}

/**
 * Every relative artifact path referenced by one sample report: scripts
 * and previews per chapter, plus the bible/asset manifests. Manifests are
 * generated index files; their contents list additional copied files that
 * this merge copies as well.
 */
function artifactPaths(artifacts: QualityArtifacts): string[] {
	const paths: string[] = []
	for (const path of Object.values(artifacts.scripts))
		if (path !== null) paths.push(path)
	for (const path of Object.values(artifacts.previews))
		if (path !== null) paths.push(path)
	if (artifacts.bibleManifest !== null) paths.push(artifacts.bibleManifest)
	if (artifacts.assetManifest !== null) paths.push(artifacts.assetManifest)
	return paths
}

/**
 * Copies every artifact referenced by the part reports into the merged
 * output directory at unchanged relative paths, plus every file listed in
 * the copied manifests. Byte-identical duplicates are shared; a path
 * collision with different content fails the merge. Returns the copied
 * absolute paths keyed by their report-relative path.
 */
async function copyArtifacts(
	parts: { dir: string; report: EvalReport }[],
	outDir: string,
): Promise<void> {
	const copied = new Map<string, Buffer>()
	const queue: { partDir: string; relative: string }[] = []
	const push = (partDir: string, relative: string) => {
		if (relative.startsWith('/') || relative.split('/').includes('..'))
			fail(`${partDir}: artifact path escapes the run directory: ${relative}`)
		queue.push({ partDir, relative })
	}

	for (const part of parts)
		for (const sample of Object.values(part.report.samples))
			for (const relative of artifactPaths(sample.artifacts))
				push(part.dir, relative)

	// Manifests list further files; the queue grows while it is drained.
	for (let index = 0; index < queue.length; index++) {
		const { partDir, relative } = queue[index]
		const source = join(partDir, relative)
		let content: Buffer
		try {
			content = await readFile(source)
		} catch (error) {
			throw new Error(
				`${partDir}: artifact referenced by report.json is unreadable: ` +
					`${relative} — ${error instanceof Error ? error.message : String(error)}`,
			)
		}
		const existing = copied.get(relative)
		if (existing !== undefined) {
			if (!existing.equals(content))
				fail(
					`artifact path collision with different content: ${relative} ` +
						`(${partDir} vs an earlier part)`,
				)
			continue
		}
		const target = join(outDir, relative)
		const resolved = resolve(target)
		if (!resolved.startsWith(resolve(outDir) + sep))
			fail(
				`${partDir}: artifact path escapes the output directory: ${relative}`,
			)
		await mkdir(join(target, '..'), { recursive: true })
		await writeFile(target, content)
		copied.set(relative, content)

		if (relative.endsWith('-manifest.json')) {
			let listed: unknown
			try {
				listed = JSON.parse(content.toString('utf8'))
			} catch (error) {
				if (!(error instanceof SyntaxError)) throw error
				throw new Error(
					`${partDir}: manifest ${relative} is not valid JSON — ` +
						error.message,
				)
			}
			if (
				!Array.isArray(listed) ||
				!listed.every((entry) => typeof entry === 'string')
			)
				fail(`${partDir}: manifest ${relative} is not a list of paths`)
			for (const entry of listed as string[]) {
				// Manifest entries are relative to the run directory root (the
				// report schema puts every artifact path there).
				push(partDir, entry)
			}
		}
	}
}

/** Every artifact path the merged report references must exist on disk. */
async function verifyArtifacts(report: EvalReport, outDir: string) {
	for (const sample of Object.values(report.samples)) {
		for (const relative of artifactPaths(sample.artifacts)) {
			try {
				await readFile(join(outDir, relative))
			} catch (error) {
				throw new Error(
					`merged report references ${relative}, but the file is unreadable ` +
						`in ${outDir} — ${error instanceof Error ? error.message : String(error)}`,
				)
			}
		}
	}
}

/**
 * Merges the given part directories into one report written to
 * `<outDir>/report.json`. Exported for tests; the CLI wrapper is main().
 */
export async function mergeReports(
	parts: readonly string[],
	outDir: string,
	label: string,
): Promise<EvalReport> {
	const loaded: { dir: string; report: EvalReport }[] = []
	for (const dir of parts) loaded.push({ dir, report: await readPart(dir) })
	checkCompatibility(loaded)

	const samples: EvalReport['samples'] = {}
	for (const part of loaded) {
		for (const [sampleId, sample] of Object.entries(part.report.samples)) {
			if (sampleId in samples)
				fail(
					`duplicate sample id "${sampleId}" in ${part.dir} — already ` +
						'present in an earlier part',
				)
			samples[sampleId] = sample
		}
	}

	const sampleList = Object.values(samples)
	const total = mergeTotalMetrics(sampleList.map((sample) => sample.total))

	// Caps sum across parts: each part ran under its own budget, so the
	// budget actually consumed by the merged work is the sum. null (uncapped)
	// in any part makes the merged cap uncapped.
	const sumCaps = (values: readonly (number | null)[]): number | null =>
		values.reduce<number | null>(
			(sum, value) => (sum === null || value === null ? null : sum + value),
			0,
		)
	const caps: EvalCaps = {
		tokenCap: sumCaps(loaded.map((part) => part.report.caps.tokenCap)),
		imageCap: sumCaps(loaded.map((part) => part.report.caps.imageCap)),
	}

	const report: EvalReport = {
		formatVersion: REPORT_FORMAT_VERSION,
		label,
		startedAt: loaded
			.map((part) => part.report.startedAt)
			.reduce((earliest, at) =>
				Date.parse(at) < Date.parse(earliest) ? at : earliest,
			),
		finishedAt: loaded
			.map((part) => part.report.finishedAt)
			.reduce((latest, at) =>
				Date.parse(at) > Date.parse(latest) ? at : latest,
			),
		source: {
			commit: loaded[0].report.source.commit,
			baseline: loaded.every((part) => part.report.source.baseline),
		},
		chaptersPerSample: loaded[0].report.chaptersPerSample,
		stagesRequested: loaded[0].report.stagesRequested,
		caps,
		models: loaded[0].report.models,
		samples,
		total,
		orchestration: mergeOrchestrationMetrics(sampleList),
		totalCostUsd: total.costUsd,
		wallClockMs: sampleList.reduce(
			(sum, sample) => sum + sample.runWallClockMs,
			0,
		),
	}

	await mkdir(outDir, { recursive: true })
	await copyArtifacts(loaded, outDir)
	await writeFile(
		join(outDir, 'report.json'),
		`${JSON.stringify(report, null, '\t')}\n`,
	)
	await verifyArtifacts(report, outDir)
	return report
}

export async function main(argv: readonly string[]): Promise<void> {
	if (argv.includes('--help') || argv.includes('-h')) {
		console.log(usageText)
		return
	}
	const cli = parseArgs(argv)
	const report = await mergeReports(cli.parts, cli.out, cli.label)
	const count = Object.keys(report.samples).length
	console.log(
		`eval merge "${cli.label}": ${cli.parts.length} part(s), ${count} ` +
			`sample(s) — report at ${cli.out}/report.json`,
	)
}

if (process.argv[1] === import.meta.filename) {
	main(process.argv.slice(2)).catch((error) => {
		console.error(error instanceof Error ? error.message : String(error))
		process.exitCode = 1
	})
}
