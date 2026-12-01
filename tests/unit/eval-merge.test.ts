/**
 * Unit tests for tools/eval/merge.ts with synthetic part directories.
 * Everything runs offline; no model calls, no cassettes needed.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { mergeReports } from '../../tools/eval/merge'
import type {
	EvalReport,
	SampleMetrics,
	StageMetrics,
} from '../../tools/eval/types'
import { REPORT_FORMAT_VERSION } from '../../tools/eval/types'

let directory: string

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-eval-merge-'))
})

afterEach(async () => {
	await rm(directory, { recursive: true, force: true })
})

/* -------------------------------------------------------------- *
 * Fixture helpers
 * -------------------------------------------------------------- */

function stageMetrics(overrides: Partial<StageMetrics> = {}): StageMetrics {
	return {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		textRequests: 0,
		imageRequests: 0,
		images: 0,
		wallClockMs: 0,
		costUsd: null,
		cacheHitRate: null,
		firstPassRate: null,
		verifyRejectionRate: null,
		repairTurnsMean: null,
		reviewIssuesBySeverity: null,
		revisionFixRate: null,
		reviewRoundsMean: null,
		visualAuditFirstPassRate: null,
		...overrides,
	}
}

function sampleMetrics(
	sampleId: string,
	overrides: Partial<SampleMetrics> = {},
): SampleMetrics {
	return {
		sampleId,
		title: sampleId,
		status: 'ok',
		error: null,
		stageOutcomes: [],
		chapterIds: ['ch0001'],
		total: stageMetrics(),
		byStage: {},
		byChapter: [],
		assets: {
			total: 0,
			placeholder: 0,
			placeholderRate: null,
			failed: 0,
			stale: 0,
			needsAttention: 0,
			assetsNeedingAttention: 0,
		},
		artifacts: {
			scripts: {},
			bibleManifest: null,
			assetManifest: null,
			previews: {},
		},
		runWallClockMs: 0,
		...overrides,
	}
}

type PartSpec = {
	sampleIds: string[]
	report?: (report: EvalReport) => EvalReport
	/** Extra artifact files keyed by relative path, written into the part. */
	files?: Record<string, string>
	/** Mutate one sample's metrics before writing. */
	sample?: (sample: SampleMetrics) => SampleMetrics
}

function baseReport(sampleIds: string[], spec: PartSpec): EvalReport {
	const samples: Record<string, SampleMetrics> = {}
	for (const id of sampleIds) {
		samples[id] = spec.sample
			? spec.sample(sampleMetrics(id))
			: sampleMetrics(id)
	}
	const report: EvalReport = {
		formatVersion: REPORT_FORMAT_VERSION,
		label: 'part',
		startedAt: '2026-11-27T10:00:00.000Z',
		finishedAt: '2026-11-27T11:00:00.000Z',
		source: { commit: 'abc123', baseline: true },
		chaptersPerSample: 2,
		stagesRequested: ['preview', 'synthesis', 'writing', 'review', 'art'],
		caps: { tokenCap: 15_000_000, imageCap: 30 },
		models: [
			{ role: 'main', model: 'devin-swe-2-1', provider: 'openai-responses' },
		],
		samples,
		total: stageMetrics(),
		totalCostUsd: null,
		wallClockMs: 0,
	}
	return spec.report ? spec.report(report) : report
}

/**
 * Writes one synthetic part directory: report.json plus whatever artifact
 * files the report references (or the caller specifies in files).
 */
async function writePart(name: string, spec: PartSpec): Promise<string> {
	const dir = join(directory, name)
	await mkdir(dir, { recursive: true })
	const report = baseReport(spec.sampleIds, spec)
	for (const [relative, content] of Object.entries(spec.files ?? {})) {
		await mkdir(join(dir, relative, '..'), { recursive: true })
		await writeFile(join(dir, relative), content)
	}
	await writeFile(join(dir, 'report.json'), `${JSON.stringify(report)}\n`)
	return dir
}

/**
 * A part whose sample carries one chapter script, one preview, a bible
 * manifest listing two files, and an asset manifest listing one file —
 * the complete artifact shape copyArtifacts produces in a real run.
 */
async function writeArtifactPart(
	name: string,
	sampleId: string,
): Promise<{ dir: string; files: Record<string, string> }> {
	const prefix = `${sampleId}/artifacts`
	const files: Record<string, string> = {
		[`${prefix}/scripts/ch0001.nvs`]: `script of ${sampleId}`,
		[`${prefix}/previews/ch0001.json`]: JSON.stringify({ sample: sampleId }),
		[`${prefix}/bible/bible/characters.json`]: `characters of ${sampleId}`,
		[`${prefix}/bible/glossary.json`]: `glossary of ${sampleId}`,
		[`${prefix}/bible-manifest.json`]: JSON.stringify([
			`${prefix}/bible/bible/characters.json`,
			`${prefix}/bible/glossary.json`,
		]),
		[`${prefix}/assets/asset-registry.json`]: `registry of ${sampleId}`,
		[`${prefix}/asset-manifest.json`]: JSON.stringify([
			`${prefix}/assets/asset-registry.json`,
		]),
	}
	const dir = await writePart(name, {
		sampleIds: [sampleId],
		files,
		sample: (sample) => ({
			...sample,
			artifacts: {
				scripts: { ch0001: `${prefix}/scripts/ch0001.nvs` },
				previews: { ch0001: `${prefix}/previews/ch0001.json` },
				bibleManifest: `${prefix}/bible-manifest.json`,
				assetManifest: `${prefix}/asset-manifest.json`,
			},
		}),
	})
	return { dir, files }
}

async function readReport(dir: string): Promise<EvalReport> {
	return JSON.parse(await readFile(join(dir, 'report.json'), 'utf8'))
}

/* -------------------------------------------------------------- *
 * Merged totals
 * -------------------------------------------------------------- */

describe('merged totals', () => {
	test('unions samples and recomputes total, cost and wall clock', async () => {
		const partA = await writePart('a', {
			sampleIds: ['yesou'],
			sample: (sample) => ({
				...sample,
				runWallClockMs: 60_000,
				total: stageMetrics({
					inputTokens: 1000,
					outputTokens: 200,
					cacheReadTokens: 500,
					textRequests: 10,
					images: 2,
					imageRequests: 1,
					costUsd: 1.5,
					wallClockMs: 55_000,
				}),
			}),
		})
		const partB = await writePart('b', {
			sampleIds: ['fusheng'],
			sample: (sample) => ({
				...sample,
				runWallClockMs: 30_000,
				total: stageMetrics({
					inputTokens: 400,
					outputTokens: 100,
					cacheReadTokens: 100,
					textRequests: 4,
					costUsd: 0.5,
					wallClockMs: 25_000,
				}),
			}),
		})
		const out = join(directory, 'merged')
		const report = await mergeReports([partA, partB], out, 'baseline')

		expect(Object.keys(report.samples).sort()).toEqual(['fusheng', 'yesou'])
		expect(report.label).toBe('baseline')
		expect(report.total.inputTokens).toBe(1400)
		expect(report.total.outputTokens).toBe(300)
		expect(report.total.cacheReadTokens).toBe(600)
		expect(report.total.textRequests).toBe(14)
		expect(report.total.images).toBe(2)
		expect(report.total.imageRequests).toBe(1)
		// Wall clock of the merged total is the sum of the per-sample total
		// bucket spans, exactly like collectMetrics sums per-sample run times.
		expect(report.total.wallClockMs).toBe(80_000)
		expect(report.totalCostUsd).toBeCloseTo(2.0)
		expect(report.total.costUsd).toBeCloseTo(2.0)
		expect(report.wallClockMs).toBe(90_000)
		// The report on disk matches the returned object.
		const onDisk = await readReport(out)
		expect(onDisk.total.inputTokens).toBe(1400)
	})

	test('cacheHitRate recomputes from merged token sums', async () => {
		const partA = await writePart('a', {
			sampleIds: ['yesou'],
			sample: (sample) => ({
				...sample,
				total: stageMetrics({ inputTokens: 100, cacheReadTokens: 300 }),
			}),
		})
		const partB = await writePart('b', {
			sampleIds: ['fusheng'],
			sample: (sample) => ({
				...sample,
				total: stageMetrics({ inputTokens: 300, cacheReadTokens: 100 }),
			}),
		})
		const out = join(directory, 'merged')
		const report = await mergeReports([partA, partB], out, 'x')
		expect(report.total.cacheHitRate).toBeCloseTo(400 / 800)
	})

	test('costUsd stays null when no part is priced', async () => {
		const partA = await writePart('a', { sampleIds: ['yesou'] })
		const partB = await writePart('b', { sampleIds: ['fusheng'] })
		const report = await mergeReports(
			[partA, partB],
			join(directory, 'merged'),
			'x',
		)
		expect(report.totalCostUsd).toBeNull()
		expect(report.total.costUsd).toBeNull()
	})

	test('agent rates pool numerator/denominator counts, severity sums', async () => {
		// Part A: 8 first-pass out of 10 finish runs; part B: 2 out of 30.
		// The pooled rate must be (8+2)/(10+30) = 0.25 — not the per-sample
		// mean (0.8+0.4)/2 = 0.6, which would weight the 10-run sample the
		// same as the 30-run one (spec finding F9).
		const counts = (
			firstPassRuns: number,
			finishRuns: number,
		): StageMetrics['agentRateCounts'] => ({
			firstPassRuns,
			finishRuns,
			verifyAccepted: 0,
			verifyRejected: 0,
			repairTurns: 0,
			reviewRounds: 0,
			fixFixed: 0,
			fixTotal: 0,
			visualFirst: 0,
			visualTotal: 0,
			runs: finishRuns,
		})
		const partA = await writePart('a', {
			sampleIds: ['yesou'],
			sample: (sample) => ({
				...sample,
				total: stageMetrics({
					firstPassRate: 0.8,
					agentRateCounts: counts(8, 10),
					reviewIssuesBySeverity: { blocker: 1, major: 2, minor: 3 },
				}),
			}),
		})
		const partB = await writePart('b', {
			sampleIds: ['fusheng'],
			sample: (sample) => ({
				...sample,
				total: stageMetrics({
					firstPassRate: 0.4,
					agentRateCounts: counts(2, 30),
					reviewIssuesBySeverity: { blocker: 0, major: 1, minor: 0 },
				}),
			}),
		})
		const report = await mergeReports(
			[partA, partB],
			join(directory, 'merged'),
			'x',
		)
		expect(report.total.firstPassRate).toBeCloseTo(0.25)
		expect(report.total.reviewIssuesBySeverity).toEqual({
			blocker: 1,
			major: 3,
			minor: 3,
		})
	})

	test('merging rates without counts (formatVersion 1 buckets) fails loudly', async () => {
		// formatVersion 1 reports carry finalized rates without the raw
		// counts; pooling them would silently weight every sample equally,
		// so the merge refuses instead of producing a wrong rate.
		const partA = await writePart('a', {
			sampleIds: ['yesou'],
			sample: (sample) => ({
				...sample,
				total: stageMetrics({ firstPassRate: 0.8 }),
			}),
		})
		const partB = await writePart('b', {
			sampleIds: ['fusheng'],
			sample: (sample) => ({
				...sample,
				total: stageMetrics({ firstPassRate: 0.4 }),
			}),
		})
		await expect(
			mergeReports([partA, partB], join(directory, 'merged'), 'x'),
		).rejects.toThrow(/rate counts/)
	})

	test('timestamps span the parts, baseline requires all parts', async () => {
		const partA = await writePart('a', {
			sampleIds: ['yesou'],
			report: (report) => ({
				...report,
				startedAt: '2026-11-27T08:00:00.000Z',
				finishedAt: '2026-11-27T09:00:00.000Z',
			}),
		})
		const partB = await writePart('b', {
			sampleIds: ['fusheng'],
			report: (report) => ({
				...report,
				startedAt: '2026-11-27T10:00:00.000Z',
				finishedAt: '2026-11-27T12:00:00.000Z',
				source: { commit: 'abc123', baseline: false },
			}),
		})
		const report = await mergeReports(
			[partA, partB],
			join(directory, 'merged'),
			'x',
		)
		expect(report.startedAt).toBe('2026-11-27T08:00:00.000Z')
		expect(report.finishedAt).toBe('2026-11-27T12:00:00.000Z')
		expect(report.source.baseline).toBe(false)
		expect(report.source.commit).toBe('abc123')

		// All-baseline parts merge to baseline: true.
		const partC = await writePart('c', { sampleIds: ['one'] })
		const partD = await writePart('d', { sampleIds: ['two'] })
		const allBaseline = await mergeReports(
			[partC, partD],
			join(directory, 'merged2'),
			'x',
		)
		expect(allBaseline.source.baseline).toBe(true)
	})

	test('caps sum across parts; any null cap nulls the sum', async () => {
		const partA = await writePart('a', {
			sampleIds: ['yesou'],
			report: (report) => ({
				...report,
				caps: { tokenCap: 10_000_000, imageCap: 20 },
			}),
		})
		const partB = await writePart('b', {
			sampleIds: ['fusheng'],
			report: (report) => ({
				...report,
				caps: { tokenCap: 5_000_000, imageCap: 10 },
			}),
		})
		const report = await mergeReports(
			[partA, partB],
			join(directory, 'merged'),
			'x',
		)
		expect(report.caps).toEqual({ tokenCap: 15_000_000, imageCap: 30 })

		const uncapped = await writePart('u', {
			sampleIds: ['botchan'],
			report: (input) => ({
				...input,
				caps: { tokenCap: null, imageCap: 5 },
			}),
		})
		const merged = await mergeReports(
			[partA, uncapped],
			join(directory, 'merged3'),
			'x',
		)
		expect(merged.caps.tokenCap).toBeNull()
		expect(merged.caps.imageCap).toBe(25)
	})
})

describe('crashed sample carry-through', () => {
	test('a crashed sample of one part survives the merge with its error', async () => {
		const partA = await writePart('a', {
			sampleIds: ['yesou'],
			sample: (sample) => ({
				...sample,
				status: 'crashed',
				error: 'watchdog timeout',
				chapterIds: [],
				byChapter: [],
			}),
		})
		const partB = await writePart('b', { sampleIds: ['fusheng'] })
		const out = join(directory, 'merged-crash')
		const report = await mergeReports([partA, partB], out, 'baseline')
		expect(report.samples.yesou.status).toBe('crashed')
		expect(report.samples.yesou.error).toBe('watchdog timeout')
		expect(report.samples.fusheng.status).toBe('ok')
		// And the on-disk merged report carries it too — compare reads files.
		const onDisk = await readReport(out)
		expect(onDisk.samples.yesou.status).toBe('crashed')
		expect(onDisk.samples.yesou.error).toBe('watchdog timeout')
	})
})

/* -------------------------------------------------------------- *
 * Artifact copying
 * -------------------------------------------------------------- */

describe('artifact copying', () => {
	test('copies referenced artifacts and manifest-listed files at the same paths', async () => {
		const a = await writeArtifactPart('a', 'yesou')
		const b = await writeArtifactPart('b', 'fusheng')
		const out = join(directory, 'merged')
		const report = await mergeReports([a.dir, b.dir], out, 'baseline')

		for (const part of [a, b]) {
			for (const [relative, content] of Object.entries(part.files)) {
				expect(await readFile(join(out, relative), 'utf8')).toBe(content)
			}
		}
		// The merged report still points at the same relative paths.
		expect(report.samples.yesou.artifacts.scripts.ch0001).toBe(
			'yesou/artifacts/scripts/ch0001.nvs',
		)
		expect(report.samples.fusheng.artifacts.bibleManifest).toBe(
			'fusheng/artifacts/bible-manifest.json',
		)
	})

	test('byte-identical shared paths are accepted', async () => {
		// Two parts referencing one shared artifact path with identical
		// content (e.g. a shared asset registry copied into both runs).
		const files = { 'shared/asset-registry.json': 'same bytes' }
		const artifactShape = (sample: SampleMetrics): SampleMetrics => ({
			...sample,
			artifacts: {
				scripts: {},
				previews: {},
				bibleManifest: null,
				assetManifest: 'shared/asset-registry.json',
			},
		})
		const partA = await writePart('a', {
			sampleIds: ['yesou'],
			files,
			sample: artifactShape,
		})
		const partB = await writePart('b', {
			sampleIds: ['fusheng'],
			files,
			sample: artifactShape,
		})
		const out = join(directory, 'merged')
		await mergeReports([partA, partB], out, 'x')
		expect(
			await readFile(join(out, 'shared/asset-registry.json'), 'utf8'),
		).toBe('same bytes')
	})

	test('path collision with different content fails', async () => {
		const shape = (sample: SampleMetrics): SampleMetrics => ({
			...sample,
			artifacts: {
				scripts: {},
				previews: {},
				bibleManifest: null,
				assetManifest: 'shared/asset-registry.json',
			},
		})
		const partA = await writePart('a', {
			sampleIds: ['yesou'],
			files: { 'shared/asset-registry.json': 'version one' },
			sample: shape,
		})
		const partB = await writePart('b', {
			sampleIds: ['fusheng'],
			files: { 'shared/asset-registry.json': 'version two' },
			sample: shape,
		})
		await expect(
			mergeReports([partA, partB], join(directory, 'merged'), 'x'),
		).rejects.toThrow(/collision/)
	})

	test('missing artifact file referenced by a part report fails', async () => {
		const partA = await writePart('a', {
			sampleIds: ['yesou'],
			sample: (sample) => ({
				...sample,
				artifacts: {
					scripts: { ch0001: 'yesou/artifacts/scripts/ch0001.nvs' },
					previews: {},
					bibleManifest: null,
					assetManifest: null,
				},
			}),
		})
		// The script file itself is never written; the failure must surface
		// the underlying read error rather than converting it into a silent skip.
		await expect(
			mergeReports([partA], join(directory, 'merged'), 'x'),
		).rejects.toThrow(/unreadable/)
	})
})

/* -------------------------------------------------------------- *
 * Rejection of incompatible parts
 * -------------------------------------------------------------- */

describe('compatibility checks', () => {
	test('rejects duplicate sample ids', async () => {
		const partA = await writePart('a', { sampleIds: ['yesou'] })
		const partB = await writePart('b', { sampleIds: ['yesou', 'fusheng'] })
		await expect(
			mergeReports([partA, partB], join(directory, 'merged'), 'x'),
		).rejects.toThrow(/duplicate sample id "yesou"/)
	})

	test('rejects mismatched source.commit', async () => {
		const partA = await writePart('a', { sampleIds: ['yesou'] })
		const partB = await writePart('b', {
			sampleIds: ['fusheng'],
			report: (report) => ({
				...report,
				source: { commit: 'different', baseline: true },
			}),
		})
		await expect(
			mergeReports([partA, partB], join(directory, 'merged'), 'x'),
		).rejects.toThrow(/source\.commit/)
	})

	test('rejects mismatched formatVersion', async () => {
		const partA = await writePart('a', { sampleIds: ['yesou'] })
		const partB = await writePart('b', {
			sampleIds: ['fusheng'],
			report: (report) => ({
				...report,
				formatVersion: 99 as typeof REPORT_FORMAT_VERSION,
			}),
		})
		await expect(
			mergeReports([partA, partB], join(directory, 'merged'), 'x'),
		).rejects.toThrow(/formatVersion/)
	})

	test('rejects mismatched chaptersPerSample, stages and models', async () => {
		const partA = await writePart('a', { sampleIds: ['yesou'] })
		const chapters = await writePart('b', {
			sampleIds: ['fusheng'],
			report: (report) => ({ ...report, chaptersPerSample: 3 }),
		})
		await expect(
			mergeReports([partA, chapters], join(directory, 'm1'), 'x'),
		).rejects.toThrow(/chaptersPerSample/)

		const stages = await writePart('c', {
			sampleIds: ['fusheng'],
			report: (report) => ({
				...report,
				stagesRequested: ['preview', 'synthesis'],
			}),
		})
		await expect(
			mergeReports([partA, stages], join(directory, 'm2'), 'x'),
		).rejects.toThrow(/stagesRequested/)

		const models = await writePart('d', {
			sampleIds: ['fusheng'],
			report: (report) => ({
				...report,
				models: [
					{
						role: 'main',
						model: 'deepseek-v4.1-flash',
						provider: 'anthropic-messages',
					},
				],
			}),
		})
		await expect(
			mergeReports([partA, models], join(directory, 'm3'), 'x'),
		).rejects.toThrow(/model/)
	})

	test('rejects a directory without report.json', async () => {
		const empty = join(directory, 'empty')
		await mkdir(empty, { recursive: true })
		await expect(
			mergeReports([empty], join(directory, 'merged'), 'x'),
		).rejects.toThrow(/report\.json/)
	})
})
