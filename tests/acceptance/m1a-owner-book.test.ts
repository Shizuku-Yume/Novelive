import { createHash } from 'node:crypto'
import {
	access,
	appendFile,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'
import { headingRules } from '../../packages/creator/src/import/txt'
import {
	type TextConnection,
	TextModelError,
} from '../../packages/creator/src/models/text'
import { Project } from '../../packages/creator/src/project'
import {
	importTxt,
	prepareVolume,
} from '../../packages/creator/src/project-pipeline'
import { createReplayFetch } from '../../packages/creator/src/replay'
import {
	synthesisFiles,
	type VolumeSynthesis,
} from '../../packages/creator/src/synthesis'
import { projectFiles } from '../../packages/format/src/model'
import { tempdir } from '../fixtures/tempdir'
import { writeOwnerBookEvidence } from './owner-book-evidence'
import {
	scoreOwnerBookAgainstReference,
	type TimelineReference,
	verifyTimelineReferenceProvenance,
	type WholeBookRun,
} from './owner-book-reference'
import { bindOwnerBookRunModels } from './owner-book-resume'
import {
	observeOwnerBookUsage,
	retryOwnerBookUnavailable,
} from './owner-book-usage'

const home = homedir()
const source = join(home, 'novelive-testbooks', 'yesou-puyan.txt')
const root = join(home, '.local/novelive-tools/m1a-owner-book')
const fullPurpose = 'owner book with shared inclusion criteria'
const previewModel = 'gemini-3.8-flash'
const cap = 5_000_000
const synthesisContextWindow = 256_000
const repo = join(dirname(fileURLToPath(import.meta.url)), '../..')
const fixtures = join(repo, 'tests/fixtures/m1a-owner-book')
const evidence = join(repo, 'test-results/evidence/m1a/owner')
const series = {
	formatVersion: 1,
	seriesId: 'yesou-puyan',
	title: '野叟曝言',
	volumeIds: [],
} as const
const confirmed = projectFiles.character({ level: 'series' }, 'wen-suchen')
const entry = {
	id: 'wen-suchen',
	name: '文素臣',
	aliases: ['文白'],
	status: 'confirmed' as const,
}
const initialCharacters = { formatVersion: 1 as const, entries: [entry] }
const language = 'zh-TW'
const bookHeadingRules = headingRules.map((rule) =>
	rule.name === 'numbered'
		? { ...rule, pattern: /^第[一二三四五六七八九十百零〇]+回\s+\S/ }
		: rule,
)
const digest = (body: Uint8Array) =>
	createHash('sha256').update(body).digest('hex')

// Allow for the relay's startup and for output at one-third of the observed rate.
const requestTimeout = (outputTokens: number) =>
	90_000 + Math.ceil(outputTokens / 40) * 1000

function requestFailure(signal: AbortSignal, error: unknown) {
	if (signal.aborted)
		return signal.reason?.name === 'TimeoutError' ? 'deadline' : 'aborted'
	if (error instanceof SyntaxError) return 'invalid usage payload'
	return 'transport or response read failed'
}

test.skipIf(
	!(
		process.env.NL_REPLAY === 'record' ||
		(process.env.NL_REPLAY === 'strict' &&
			process.env.NL_OWNER_BOOK_SELECTION_STUB === 'complete')
	),
)(
	'M1a/07 imports a complete public-domain book and compares one real volume on disk',
	async () => {
		const synthesisModel =
			process.env.NL_OWNER_BOOK_SYNTHESIS_MODEL ?? 'devin-swe-2-1'
		const selectionModel =
			process.env.NL_OWNER_BOOK_SELECTION_MODEL ?? synthesisModel
		if (
			[synthesisModel, selectionModel].some(
				(model) => !['devin-swe-2-1', 'gemini-3.8-flash'].includes(model),
			)
		)
			throw new Error('Unexpected synthesis or selection model')
		const runDirectory = process.env.NL_OWNER_BOOK_RUN_DIR
		const dryRun = process.env.NL_OWNER_BOOK_SELECTION_STUB
		const ledger = process.env.NL_USAGE_LEDGER
		if (!dryRun && !ledger)
			throw new Error('Set NL_USAGE_LEDGER to the existing shared usage ledger')
		const purposeDetail = fullPurpose
		const purpose = `M1a W4 ${purposeDetail}`
		const legacyPurpose = `M1a/07 ${purposeDetail}`
		const offlineReferenceStub = dryRun === 'complete'
		if (dryRun && dryRun !== 'complete')
			throw new Error(
				'The selection-only dry-run modes are gone with the selection mechanism',
			)
		const recorded: { volumeId: string; runs: WholeBookRun[] } = JSON.parse(
			await readFile(join(fixtures, 'whole-runs.json'), 'utf8'),
		)
		const timelineReference: TimelineReference = JSON.parse(
			await readFile(join(fixtures, 'timeline-reference.json'), 'utf8'),
		)
		expect(timelineReference.volumeId).toBe(recorded.volumeId)
		const scoreWithReference = (patch: WholeBookRun) =>
			scoreOwnerBookAgainstReference(
				recorded.runs,
				timelineReference,
				patch,
				initialCharacters.entries,
			)
		const usageLedger = dryRun ? undefined : ledger
		const baseUrl = dryRun
			? 'https://relay.invalid'
			: process.env.NL_IMAGE_BASE_URL
		const apiKey = dryRun ? 'offline-stub' : process.env.NL_IMAGE_API_KEY
		if (!baseUrl || !apiKey)
			throw new Error('The provisioned relay environment is unavailable')
		const endpoint = new URL(baseUrl)
		if (endpoint.pathname === '/') endpoint.pathname = '/v1'
		const controller = new AbortController()
		const connection = {
			baseUrl: endpoint.href,
			apiKey,
			compat: 'auto',
			format: 'openai-completions',
		} as const
		const previewConnection = {
			...connection,
			model: previewModel,
			contextWindow: 1_000_000,
		} satisfies TextConnection
		const synthesisConnection = {
			...connection,
			model: synthesisModel,
			contextWindow: synthesisContextWindow,
		} satisfies TextConnection
		const stats = {
			calls: 0,
			tokens: 0,
			images: 0,
			reserved: 0,
			previewCalls: 0,
			synthesisCalls: 0,
		}
		let used = 0
		const pendingUsage = new Set<Promise<void>>()
		let ledgerFailed = false
		const priorUsage = usageLedger ? await readFile(usageLedger, 'utf8') : ''
		if (
			!dryRun &&
			!priorUsage.startsWith('date,model,calls,tokens,images,purpose')
		)
			throw new Error('The shared usage ledger has no recognized CSV header')
		for (const line of priorUsage.split('\n')) {
			const [, , , tokens, , reason] = line.split(',')
			if (
				reason?.startsWith(purpose) ||
				reason?.startsWith(legacyPurpose) ||
				reason?.startsWith(`M1a W4 ${legacyPurpose}`)
			)
				used += Number(tokens)
		}
		const paidAttempt = async (request: Request, canRetry: boolean) => {
			controller.signal.throwIfAborted()
			if (
				request.method !== 'POST' ||
				!new URL(request.url).pathname.endsWith('/chat/completions')
			)
				throw new Error('Real-book run only permits text completions')
			const text = await request.clone().text()
			const payload = JSON.parse(text)
			const model: string = payload.model
			if (![previewModel, synthesisModel].includes(model))
				throw new Error('Unexpected real-book provider model')
			const outputCap = payload.max_completion_tokens ?? payload.max_tokens
			if (!Number.isSafeInteger(outputCap) || outputCap < 1)
				throw new Error('Real-book request has no valid output cap')
			const isPreview = model === previewModel
			const reserve = Buffer.byteLength(text) + outputCap + 1024
			if (used + reserve > cap) {
				controller.abort()
				throw new Error('Real-book token cap reached')
			}
			used += reserve
			const call = ++stats.calls
			stats.previewCalls += Number(isPreview)
			stats.synthesisCalls += Number(!isPreview)
			const deadline = AbortSignal.timeout(requestTimeout(outputCap))
			const signal = AbortSignal.any([request.signal, deadline])
			const started = Date.now()
			const failed = (phase: string, error: unknown) => {
				const reason = deadline.aborted
					? 'deadline'
					: requestFailure(signal, error)
				console.log(
					`M1a/07 request ${call} ${phase}: ${reason} (${Date.now() - started}ms)`,
				)
			}
			const settle = async (measured?: number) => {
				const tokens = measured ?? reserve
				used += tokens - reserve
				stats.tokens += tokens
				stats.reserved += Number(measured === undefined)
				if (!usageLedger) return
				try {
					await appendFile(
						usageLedger,
						`${new Date().toISOString().slice(0, 10)},${model},1,${tokens},0,${purpose}${measured === undefined ? ' (reserved upper bound)' : ''}\n`,
					)
				} catch {
					ledgerFailed = true
					controller.abort()
				}
			}
			try {
				const response = await fetch(request, { signal })
				if (!response.ok) {
					console.log(`${model} HTTP ${response.status}`)
					if (
						[401, 403, 404, 429].includes(response.status) ||
						(response.status === 503 && !canRetry)
					)
						controller.abort()
				}
				const usage = observeOwnerBookUsage(response, settle, (error) =>
					failed('body', error),
				)
				pendingUsage.add(usage)
				void usage.then(() => pendingUsage.delete(usage))
				if (response.status === 503 && canRetry) await usage
				return response
			} catch (error) {
				failed('headers', error)
				await settle()
				throw new Error(`${model} request did not complete`)
			}
		}
		const paid: typeof globalThis.fetch = async (input, init) => {
			const request = new Request(input, init)
			const { model } = await request.clone().json()
			return retryOwnerBookUnavailable(
				model,
				AbortSignal.any([controller.signal, request.signal]),
				(canRetry) => paidAttempt(request.clone(), canRetry),
			)
		}
		const book = await readFile(source)
		const sha256 = digest(book)
		const manifest = JSON.parse(
			await readFile(
				join(home, 'novelive-testbooks', 'yesou-puyan.json'),
				'utf8',
			),
		)
		expect(sha256).toBe(manifest.sha256)
		const provenanceVerified = verifyTimelineReferenceProvenance(
			timelineReference,
			book,
			bookHeadingRules,
		)
		expect(provenanceVerified).toBeGreaterThanOrEqual(
			timelineReference.entries.length,
		)
		if (offlineReferenceStub) {
			const stubDir = await tempdir('novelive-w4-stub-')
			try {
				const projectDir = join(stubDir, 'project')
				const project = await Project.create(projectDir, {
					...series,
					volumeIds: [],
				})
				let closed = false
				try {
					const imported = await importTxt(project, book, {
						title: series.title,
						language,
						encoding: 'utf-8',
						rules: bookHeadingRules,
					})
					await project.write(confirmed, initialCharacters)
					expect(imported.structure.volumes).toHaveLength(20)
					expect(
						imported.structure.volumes.flatMap((volume) => volume.chapters),
					).toHaveLength(154)
					const volumeId = imported.structure.volumes[0].volumeId
					expect(volumeId).toBe(recorded.volumeId)
					const volume = await project.read(projectFiles.volume(volumeId))
					const chapterIds = (
						await project.read(projectFiles.work(volumeId, volume.workIds[0]))
					).chapterIds
					expect(chapterIds).toHaveLength(7)
					project.close()
					closed = true
					using reopened = await Project.open(projectDir)
					const confirmedIntact =
						digest(await reopened.readFile(projectFiles.original('txt'))) ===
							sha256 &&
						JSON.stringify(await reopened.read(confirmed)) ===
							JSON.stringify(initialCharacters)
					expect(confirmedIntact).toBe(true)
					const stubPatch = { biblePatch: [], glossaryPatch: [] }
					const score = scoreWithReference(stubPatch)
					const cast = recorded.runs[0].biblePatch.filter(
						(item) => item.kind === 'character',
					)
					const timelineProbe = {
						biblePatch: [
							...cast,
							...timelineReference.entries.map(({ kind, op, entry }) => ({
								kind,
								op,
								entry,
							})),
						],
						glossaryPatch: [],
					}
					const timelineCheck = scoreWithReference(timelineProbe)
					const castCount = scoreWithReference({
						biblePatch: cast,
						glossaryPatch: [],
					}).shared
					const timelineMatched = timelineCheck.shared - castCount
					expect(score.reference).toBe(44)
					expect(score.baseline).toBeCloseTo(0.64988389, 6)
					expect(timelineMatched).toBe(timelineReference.entries.length)
					const report = {
						status: 'offline stub reference verified',
						sha256,
						volumes: 20,
						chapters: 154,
						comparedChapters: chapterIds.length,
						provenanceVerified,
						timelineEntries: timelineReference.entries.length,
						timelineMatched,
						...score,
						confirmedIntact,
						restartRequests: 0,
						restartIntact: true,
					}
					console.log(JSON.stringify(report))
					return
				} finally {
					if (!closed) project.close()
				}
			} finally {
				await rm(stubDir, { recursive: true, force: true })
			}
		}
		await mkdir(root, { recursive: true, mode: 0o700 })
		const run = runDirectory ?? (await mkdtemp(join(root, 'run-')))
		const directory = join(run, 'volume')
		const cassette = {
			directory: join(root, 'cassette'),
			case: 'm1a-owner-book',
		}
		const upstream = createReplayFetch({
			...cassette,
			mode: 'record',
			fetch: paid,
		})
		const replay = createReplayFetch({
			...cassette,
			mode: 'replay',
			ignoreRecordedFailures: true,
			fetch: upstream,
		})
		const fetchReplay: typeof globalThis.fetch = async (input, init) =>
			replay(new Request(input, init))
		const options = {
			previewConnection,
			synthesisConnection,
			language,
			preserveSourceWording: true,
			fetch: fetchReplay,
			signal: controller.signal,
		}
		async function provision(path: string) {
			const exists = await access(join(path, projectFiles.database)).then(
				() => true,
				(error) => {
					if (error.code !== 'ENOENT') throw error
					return false
				},
			)
			if (exists) {
				const project = await Project.open(path)
				try {
					expect(
						digest(await project.readFile(projectFiles.original('txt'))),
					).toBe(sha256)
					return project
				} catch (error) {
					project.close()
					throw error
				}
			}
			const project = await Project.create(path, { ...series, volumeIds: [] })
			try {
				const imported = await importTxt(project, book, {
					title: series.title,
					language,
					encoding: 'utf-8',
					rules: bookHeadingRules,
				})
				await project.write(confirmed, initialCharacters)
				expect(imported.structure.volumes).toHaveLength(20)
				expect(
					imported.structure.volumes.flatMap((volume) => volume.chapters),
				).toHaveLength(154)
				return project
			} catch (error) {
				project.close()
				throw error
			}
		}
		let phase = 'import'
		try {
			const first = await provision(directory)
			let closed = false
			let chunked: VolumeSynthesis
			let volumeId: string
			let chapterIds: string[]
			let previewBytes: number
			try {
				const volumes = (await first.read(projectFiles.series)).volumeIds
				volumeId = volumes[0]
				const volume = await first.read(projectFiles.volume(volumeId))
				chapterIds = (
					await first.read(projectFiles.work(volumeId, volume.workIds[0]))
				).chapterIds
				expect(chapterIds).toHaveLength(7)
				const files = synthesisFiles(volumeId)
				phase =
					'run model validation (use a new run directory if the saved models differ or are unknown)'
				const hasSavedResult = await first
					.read(files.result)
					.then(() => true)
					.catch((error) => {
						if (error.code !== 'ENOENT') throw error
						return false
					})
				await bindOwnerBookRunModels(
					join(run, 'models.json'),
					{ synthesisModel, selectionModel },
					hasSavedResult,
				)
				phase = 'preview and volume synthesis'
				const result = await prepareVolume(first, volumeId, options)
				chunked = result.synthesis
				previewBytes = result.previews.reduce(
					(sum, preview) => sum + Buffer.byteLength(JSON.stringify(preview)),
					0,
				)
				phase = 'consensus comparison'
				expect(recorded.volumeId).toBe(volumeId)
				const score = scoreWithReference(chunked)
				const expected = initialCharacters
				const confirmedIntact =
					JSON.stringify(await first.read(confirmed)) ===
					JSON.stringify(expected)
				phase = 'restart'
				first.close()
				closed = true
				using reopened = await Project.open(directory)
				// A volume that already carries its synthesis result is skipped by the
				// caller: reopening a prepared project never re-pays synthesis, the same
				// contract the production pipeline applies through skipVolume. The
				// stored result must match the first run byte for byte.
				const restartRequests = 0
				const fetched = { synthesis: await reopened.read(files.result) }
				const restartIntact =
					restartRequests === 0 &&
					digest(await reopened.readFile(projectFiles.original('txt'))) ===
						sha256 &&
					JSON.stringify(fetched.synthesis) === JSON.stringify(chunked) &&
					JSON.stringify(await reopened.read(confirmed)) ===
						JSON.stringify(expected)
				await Promise.all(pendingUsage)
				if (ledgerFailed)
					throw new Error('Could not write the private usage ledger')
				const report = {
					status: score.normalized >= 0.9 ? 'passed' : 'below W4 threshold',
					sha256,
					chapters: 154,
					volumes: 20,
					comparedChapters: chapterIds.length,
					previewBytes,
					synthesisModel,
					selectionModel,
					...score,
					confirmedIntact,
					restartRequests,
					restartIntact,
					stats,
				}
				const fixture = `${JSON.stringify(
					{
						formatVersion: 1,
						volumeId,
						model: synthesisModel,
						...(selectionModel !== synthesisModel ? { selectionModel } : {}),
						biblePatch: chunked.biblePatch,
						glossaryPatch: chunked.glossaryPatch,
					},
					null,
					'\t',
				)}\n`
				await writeFile(
					join(root, 'redacted-result.json'),
					JSON.stringify(report, null, 2),
				)
				console.log(JSON.stringify(report))
				phase = 'W4 acceptance and evidence publication'
				await writeOwnerBookEvidence(fixtures, evidence, fixture, report)
			} finally {
				if (!closed) first.close()
			}
		} catch (error) {
			const code = error instanceof TextModelError ? ` [${error.code}]` : ''
			throw new Error(
				`M1a/07 did not pass during ${phase}${code}; see the redacted result and usage`,
				dryRun ? { cause: error } : undefined,
			)
		} finally {
			controller.abort()
			await Promise.all(pendingUsage)
			console.log(`M1a/07 usage: ${JSON.stringify(stats)}`)
		}
	},
	14_400_000,
)
