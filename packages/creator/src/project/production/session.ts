import { createHash } from 'node:crypto'
import {
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from 'node:fs'
import { readdir, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { Style } from '@novelive/format/model'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { contentCopySync } from '../../cache-copy'
import type { CommitApproval } from '../../chat/tools'
import {
	type CommandInput,
	creatorCommandError,
	type EventEnvelope,
	type ProductionSnapshot,
} from '../../contract'
import {
	withResourceLock,
	writeAuditedFiles,
} from '../../editor/history/storage'
import { applyDerivedAccent } from '../../editor/rules/settings'
import { isFsError } from '../../fs-error'
import {
	classifyVisualIdeaUploads,
	cropSelectedIllustrations,
	readImportWizard,
	reportVisualIdea,
	visualIdeaReferences,
	type WizardReport,
} from '../../import/wizard'
import {
	type IllustrationCropIndex,
	knownCharacterRoster,
	readIllustrationCropIndex,
} from '../../import/wizard/illustration-crops'
import { resolveImageCapabilities } from '../../models/image'
import type { ArtBible } from '../../pipeline/art'
import { installBase } from '../../pipeline/art/install'
import { createArtContext, writeRegistry } from '../../pipeline/art/production'
import {
	adoptIllustrationStyle,
	bindLibraryStyle,
	colourIllustrations,
} from '../../pipeline/art/style-binding'
import { chooseStyleSample } from '../../pipeline/art/style-samples'
import {
	drawCostumeBatch,
	drawMainVisual,
	drawStyleSampleBatch,
	mainVisualPath,
	redrawCostumeBatch,
} from '../../pipeline/art/visual-workbench'
import {
	ChapterScheduler,
	type ProductionWorker,
} from '../../scheduler/chapter'
import { readQueueWork } from '../../scheduler/work-queue'
import { createStyleLibraryStore } from '../../style-library'
import { existing } from '../../synthesis/patch'
import { withUsage } from '../../usage'
import { chapterImageBudget, SpendBudgetError } from '../../usage/spend'
import { encodeProjectDocument, Project } from '../index'
import {
	chapterWorker,
	productionBible,
	productionModels,
} from '../production-worker.js'
import { persistOwnedEntries } from '../series/ownership'
import {
	addCandidateVersion,
	clearGroupFailure,
	clearStaleGroupFailures,
	finalizeCard,
	firstChapterReady,
	hasGroupFailure,
	isCardFinal,
	latestVersion,
	markCurrentVersion,
	markGroupPermanentFailure,
	prepareRedraw,
	readGroupFailures,
	readWorkbenchState,
	registerCards,
	reopenCard,
	reopenStaleCount,
	resolveVersionCandidate,
	styleFinal,
	type WorkbenchCard,
} from '../visual-workbench'
import {
	listCharacterCrops,
	removeCharacterReference,
	setCharacterReference,
	slotOf,
	uploadCharacterReference,
} from '../visual-workbench/references'
import { cache, directory, identity } from './bindings'
import { crashPaused, fail } from './fail'
import { startPreparation } from './preparation'
import { type PreparationProgress, workSpend } from './progress'
import { recoverProject } from './recovery'
import {
	persistPreparationStages,
	preparationReachedVisualStages,
	preparationSnapshot,
	readPreparationState,
	writePreparationState,
} from './state'
import type { Preparation, ProductionHost, ProductionSession } from './types'
import { admitVisual, approvedVisual, visualOwner } from './visual'

function imageModelIdentity(
	image: { model?: string; family?: 'openai' | 'seedream' } | undefined,
): string {
	return JSON.stringify([
		image?.model ?? '',
		resolveImageCapabilities(image?.family).family,
	])
}

/**

 * Session assembly: open a project, wire the chapter scheduler to the work
 * queue, run the visual confirmation flow and expose the per-work command
 * surface (confirm/continue/retry/redo/pick/rewrite/redraw/adopt/asset).
 */
export async function open(
	host: ProductionHost,
	workId: string,
): Promise<ProductionSession> {
	const project = await Project.open(await directory(host, workId))
	let scheduler: ChapterScheduler | undefined
	try {
		await recoverProject(host, project)
		const link = await identity(project, workId)
		const { volumeId } = link
		const work = await project.read(projectFiles.work(volumeId, workId))
		const chapterTitles = Object.fromEntries(
			await Promise.all(
				work.chapterIds.map(async (chapterId) => [
					chapterId,
					(
						await project.read(
							projectFiles.chapter({ volumeId, workId, chapterId }),
						)
					).title,
				]),
			),
		)
		// 写手预设随作品设置走（PRD-7）：每次解析模型都重读 work.json，
		// 创作者在作品设置里换预设后，还没开始的任务用新预设。读取与
		// 写回（editor.saveSettings、Agent 提案）共用同一把 settings:
		// 资源锁，与 input.ts 的步骤输入组装同一粒度——刷新观测到的
		// 文档永远不会与一次进行中的写回交错。
		const settings = async () =>
			productionModels(
				host.config,
				(
					await withResourceLock(project, `settings:${workId}`, () =>
						project.read(projectFiles.work(volumeId, workId)),
					)
				).settings.writerPresetId,
				host.stages,
			)
		const models = await settings()
		let currentImageModel = imageModelIdentity(models.image)
		const projectReplay = host.productionReplay(project)
		const {
			art,
			worker,
			setModels,
			setWork,
			rewriteScene,
			redraw,
			adoptImage,
			imageConcurrency,
		} = chapterWorker(
			project,
			volumeId,
			work,
			models,
			projectReplay,
			host.budget,
			host.cacheDir,
		)
		const service = art(host.shutdown.signal)
		const data = project.database
		// The idempotent open-path insert must order exactly like
		// registerWork's MAX+1: writing 0 for every work ties positions across
		// a series and the queue order then falls back to attach order until
		// the first manual move.
		data
			.prepare(
				`INSERT OR IGNORE INTO work (work_id, title, queue_pos, created_at)
				SELECT ?, ?, COALESCE(MAX(queue_pos), 0) + 1, ? FROM work`,
			)
			.run(workId, work.title, Date.now())
		const started = data
			.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
			.get(workId)
		let activePreparation: Preparation | undefined
		const progressSubscriptions = new WeakSet<Preparation>()
		const subscribeProgress = (preparation: Preparation) => {
			// Live surfaces (D3/spec rule 5): every counter mutation re-emits the
			// snapshot. Unit settles are seconds apart, so emit's synchronous
			// publish costs nothing; the queue event rides the same emission.
			if (progressSubscriptions.has(preparation)) return
			progressSubscriptions.add(preparation)
			preparation.progress.subscribe(() => {
				// Mirror the counters into the persisted row: a stopped/failed/crashed
				// preparation keeps its per-stage detail and spend windows across
				// restarts (PREP-6/COST-1). One small JSON write per unit settle —
				// units are seconds apart, so this never batches.
				persistPreparationStages(project, workId, preparation.progress.stages())
				if (!host.shutdown.signal.aborted) emit()
			})
		}
		async function prepare(resuming = false) {
			const currentModels = await settings()
			let preparation = host.preparations.get(project.root)
			while (preparation && !(await preparation.has(volumeId))) {
				// The dying run's own outcome is irrelevant here — it is being
				// evicted precisely because it cannot serve this volume (dead
				// controller or missing gate). Awaiting its settle must not
				// rethrow the corpse's rejection into the fresh launch, which
				// would misreport the restart as failed with the old run's error.
				await preparation.running.catch(() => {})
				if (host.preparations.get(project.root) === preparation)
					host.preparations.delete(project.root)
				preparation = host.preparations.get(project.root)
			}
			host.checkOpen()
			if (!preparation) {
				preparation = startPreparation(
					host,
					project.root,
					work.language,
					currentModels,
					resuming ? volumeId : undefined,
					(volumeReady) =>
						// Preparation streams bible entries per volume: every committed
						// synthesis batch already fired `synthesis`; finishing the volume
						// (or the whole preparation) invalidates again so surfaces drop
						// their preparing banner and reload the final state.
						host.notify?.bibleChanged(workId, volumeReady, 'preparation'),
				)
				host.preparations.set(project.root, preparation)
			}
			activePreparation = preparation
			subscribeProgress(preparation)
			return preparation
		}
		/**
		 * The preparation the session itself launched, captured the moment
		 * `prepare()` first resolves it — before any consumer can observe
		 * the run. `production.start`/`continue` await its underway boundary:
		 * the promise of the exact run this launch started, never a shared
		 * series neighbor's, so a start failure is attributed to the command
		 * that caused it (D2/IPC-17).
		 */
		let launchedUnderway: Promise<void> | undefined
		// Rejects the in-flight launch's underway boundary without touching the
		// persisted preparation state: a blocked preparation is honestly
		// 'blocked' (never 'failed'), yet the explicit continue must still
		// surface the prerequisite instead of hanging or resolving silent.
		let resolveLaunchedUnderway: (() => void) | undefined
		const pausedAfterCrash = crashPaused(project, workId)
		let continuing: Promise<ProductionSnapshot> | undefined
		// 视觉设定工作台（规格：定稿取代确认点 1）：候选批次失败后重跑准备的
		// 张数计数（沿用 PREP-9 语义，不入库）；批次中途失败时按组保留。
		const workbenchFailed = new Map<string, number>()
		// 数据库里没有任何版本行、但批次跑过且全废的造型组 key
		// （cardId/costumeId）：快照投影的空组补集——整批失败不等于
		// 这组不存在，界面要能渲染它（重试入口）。重启后清空：
		// 恢复批次重跑成功就有真实版本行，仍失败则由重跑自己再补进。
		const emptyCostumeGroups = new Set<string>()
		// 正在异步重画的造型组 key（cardId/costumeId）：快照 drawing 标记的数据源，
		// production.stop 中止在飞批次（沿用旧 regenerateCandidates 的停止语义）。
		// error 记录批次爆炸的失败（视觉错误码 + 消息）：快照按组透出——
		// 命令早已返回成功快照，失败不能只留在 console。中止不算失败。
		let regenerating:
			| {
					key: string
					controller: AbortController
					done: Promise<void>
					error?: { code: string; message: string }
			  }
			| undefined
		// 上一次重画批次的组 key 与错误（regenerating 清空后快照继续透出，
		// 直到同组下一次重画启动——创作者总要能看到「那次重画炸了」）。
		let lastRedrawError:
			| { key: string; error: { code: string; message: string } }
			| undefined
		// 画风定稿后在飞的主视觉绘制：快照 mainVisualPending 的数据源。
		let mainVisualJob: Promise<void> | undefined
		// 主视觉文件落盘时刻与路径（快照 mainVisual 的数据源）：路径经
		// pipeline/art 的 mainVisualPath 判定（画风条目所有者层级）——绘制
		// 落盘、快照探测与封面/主色消费方从此是同一份判定，不再各猜路径。
		// 会话内缓存一次：一张作品的主视觉路径在定稿后不再变化（画风条目
		// 的所有权在定稿时落定）；还没定稿的会话探测不到文件，与此前一致。
		let mainVisualFile: { path: string; drawnAt: number } | undefined
		let styleRedrawPending = false
		let admitted = false

		// Volume preparation (chapter previews, synthesis, visual candidates)
		// takes minutes with real models. The session is admitted before it and
		// reports it through the snapshot instead of holding production.get.
		let preparing: Promise<void> | undefined
		let preparationController: AbortController | undefined
		let detachPreparationConsumer: (() => void) | undefined
		// The visual step this session is currently inside. Preparation stage
		// attribution cannot come from the shared progress reporter alone:
		// synthesis for later volumes is still running there while this work's
		// candidate batch is what actually failed, so the reporter would
		// misattribute the failure to synthesis.
		let visualStage: 'screening' | 'candidates' | undefined
		let summary = (
			await existing(() => project.read(projectFiles.skeleton(volumeId)))
		)?.overview
		const records: EventEnvelope[] = []
		const seen = new Set<string>()

		// Only the interactive-writing steps become chapter records; the
		// guard narrows the persisted free-form purpose string into the
		// contract's step union.
		function recordableStep(
			purpose: string,
		): 'write' | 'review' | 'stage' | 'draw' | undefined {
			return purpose === 'write' ||
				purpose === 'review' ||
				purpose === 'stage' ||
				purpose === 'draw'
				? purpose
				: undefined
		}

		function envelope<
			K extends 'production.chapterRecord' | 'production.snapshot',
		>(
			type: K,
			payload: Extract<EventEnvelope['event'], { type: K }>['payload'],
		): EventEnvelope {
			return {
				scope: 'work',
				scopeId: workId,
				seq: ++host.seq,
				at: new Date().toISOString(),
				event: { type, payload } as EventEnvelope['event'],
			}
		}
		function livePreparation() {
			return activePreparation ?? host.preparations.get(project.root)
		}

		function queuePreparation() {
			if (
				data
					.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
					.get(workId)
			)
				return undefined
			const persisted = readPreparationState(project, workId)
			if (!persisted || persisted.status === 'idle') return undefined
			const live = livePreparation()
			const aggregate = live?.progress.aggregate() ?? { done: 0, total: 0 }
			const activeStage = live?.progress.activeStage()
			return {
				status: persisted.status,
				...(activeStage ? { activeStage } : {}),
				done: aggregate.done,
				total: aggregate.total,
			}
		}

		function racePreparationAbort<T>(
			pending: Promise<T>,
			signal: AbortSignal,
		): Promise<T> {
			const abortError = () => ({
				code: 'cancelled' as const,
				message: '制作准备已停止',
			})
			if (signal.aborted) return Promise.reject(abortError())
			const aborted = Promise.withResolvers<never>()
			signal.addEventListener('abort', () => aborted.reject(abortError()), {
				once: true,
			})
			return Promise.race([pending, aborted.promise])
		}

		function preparationFailureStage() {
			// The precise visual step wins over the shared reporter: synthesis
			// for later volumes is still running there when this work's
			// screening or candidate batch is what actually threw.
			if (visualStage) return visualStage
			const stages = livePreparation()?.progress.stages() ?? []
			return (
				stages.find((stage) => stage.status === 'failed')?.id ??
				stages.find((stage) => stage.status === 'running')?.id ??
				'preview'
			)
		}

		function snapshot(): ProductionSnapshot {
			const result = queue.snapshot(workId)
			// D5: before the chapter rows exist (preparation still running), the
			// chapter list is the work's full chapterIds in waiting state —
			// "暂无章节" is never honest for an imported work.
			const chapters = result.chapters.length
				? result.chapters
				: work.chapterIds.map((chapterId, index) => ({
						chapterId,
						status: 'waiting' as const,
						priority: index === 0,
					}))
			// The live reporter survives eviction from the host map (a failed run
			// deletes itself there) through the session-retained activePreparation —
			// exactly the failure/stop moments are when per-stage detail matters.
			const live = livePreparation()
			const persisted = readPreparationState(project, workId)
			const preparation = persisted
				? preparationSnapshot(
						project,
						workId,
						() => live?.progress.stages() ?? [],
					)
				: undefined
			return {
				...result,
				chapters,
				exportTarget: { projectRoot: project.root, volumeId },
				title: work.title,
				summary,
				chapterTitles,
				visual: workbenchVisual(),
				// COST-1: the whole work's cumulative spend — every usage row without
				// windows, preparation and chapter production alike, live on every
				// emission and honest after restarts.
				spend: workSpend(project, workId),
				...(preparation ? { preparation } : {}),
				...attentionFields(),
			}
		}
		// Review-exhausted base assets surface with their persisted candidates
		// (spec §4.6). The candidate files live in the project; display copies
		// are content-addressed into the cache directory, written once each.
		const attentionCopyMemo = new Map<string, string>()
		// Registry types are stable for this purpose: an entry never changes
		// type once registered. The parsed registry is memoized per session
		// and keyed on the file's content bytes, so repeat emissions cost one
		// small read (never a re-parse per attention row) while a rewritten
		// registry — a chapter draw registering new assets — invalidates
		// itself.
		const registryPath = 'assets/asset-registry.json'
		let registryMemo: { raw: string; types: Map<string, string> } | undefined
		function registryType(assetKey: string): string | undefined {
			let raw: string
			try {
				raw = readFileSync(join(project.root, registryPath)).toString('utf8')
			} catch (error) {
				// A work that never ran its art stage has no registry yet — the only
				// absence is the missing file. Anything else (read failure, invalid
				// JSON) propagates: the attention snapshot must not paper over it.
				if (isFsError(error, 'ENOENT')) return undefined
				throw error
			}
			if (registryMemo?.raw !== raw) {
				const registry = JSON.parse(raw) as {
					entries: { id: string; type: string }[]
				}
				registryMemo = {
					raw,
					types: new Map(registry.entries.map(({ id, type }) => [id, type])),
				}
			}
			return registryMemo.types.get(assetKey)
		}
		function attentionFields(): Pick<ProductionSnapshot, 'attention'> {
			const rows = project.database
				.prepare(
					`SELECT a.asset_key, a.kind, r.error_message AS issue,
						json_extract(r.meta, '$.attentionCandidates') AS candidates
					FROM asset a
					LEFT JOIN task t ON t.work_id = a.work_id AND t.kind = 'image' AND t.ref_id = a.asset_key
					LEFT JOIN run r ON r.run_id = t.run_id
					WHERE a.work_id = ? AND a.status = 'needs_attention'
					ORDER BY a.asset_key`,
				)
				.all(workId) as {
				asset_key: string
				kind: 'base' | 'variant' | 'cg'
				issue: string | null
				candidates: string | null
			}[]
			const attention = rows.flatMap((row) => {
				const stored: { id: string; path: string }[] = row.candidates
					? JSON.parse(row.candidates)
					: []
				const candidates = stored.flatMap((candidate) => {
					try {
						// Attention candidates are immutable once persisted, so the
						// content-addressed copy is memoized per session: repeat
						// emissions cost nothing after the first copy.
						const memoKey = `${workId}:${candidate.path}`
						let file = attentionCopyMemo.get(memoKey)
						if (!file) {
							const bytes = readFileSync(join(project.root, candidate.path))
							file = `production/${createHash('sha256').update(bytes).digest('hex')}.webp`
							const destination = join(host.cacheDir, file)
							if (!existsSync(destination)) {
								mkdirSync(dirname(destination), { recursive: true })
								writeFileSync(destination, bytes)
							}
							attentionCopyMemo.set(memoKey, file)
						}
						return [{ id: candidate.id, cachePath: file }]
					} catch (error) {
						// Narrow condition: the candidate file was manually deleted or
						// never materialized — the row drops out of the picker with a
						// visible warning; every other failure propagates.
						if (isFsError(error, 'ENOENT')) {
							console.warn(
								`Attention candidate missing on disk (${candidate.path}):`,
								error,
							)
							return []
						}
						throw error
					}
				})
				if (!candidates.length) return []
				// The precise asset kind lives in the registry (`type`); the
				// database only distinguishes base/variant/cg, and key shape is
				// not a reliable proxy (character bases and locations share the
				// two-segment shape).
				const type = registryType(row.asset_key)
				const kind: 'character' | 'location' | 'cg' =
					type === 'character' || type === 'expression'
						? 'character'
						: type === 'cg'
							? 'cg'
							: 'location'
				return [
					{
						assetId: row.asset_key,
						kind,
						issue: row.issue ?? '',
						candidates,
					},
				]
			})
			return attention.length ? { attention } : {}
		}
		function emit() {
			if (host.shutdown.signal.aborted) return
			const status = snapshot()
			host.workQueue.changed()
			// Image runs carry the longest, most failure-prone work of the
			// draw step; key them to the chapter whose task depends on them
			// so the per-chapter records show the draw step too (PROD-3). One
			// batched lookup per emit — a chapter's image fan-out makes a
			// per-run query quadratic over a long production.
			const imageOwner = new Map<string, string>()
			for (const row of data
				.prepare(
					`SELECT i.ref_id AS image, c.ref_id AS chapter FROM task_dep d
					JOIN task c ON c.task_id = d.task_id AND c.kind = 'chapter'
					JOIN task i ON i.task_id = d.depends_on AND i.kind = 'image'
					WHERE i.work_id = ? AND d.soft = 0
					ORDER BY c.seq`,
				)
				.all(workId) as { image: string; chapter: string }[])
				if (!imageOwner.has(row.image)) imageOwner.set(row.image, row.chapter)
			for (const run of queue.runLog(workId)) {
				const chapterId =
					run.kind === 'chapter' ? run.ref : imageOwner.get(run.ref)
				if (!chapterId) continue
				run.steps.forEach((step, index) => {
					const purpose = recordableStep(step.purpose)
					if (!purpose) return
					const key = `${run.runId}/${index}`
					if (seen.has(key)) return
					seen.add(key)
					const status =
						step.status === 'completed'
							? 'done'
							: step.status === 'cancelled'
								? 'cancelled'
								: 'failed'
					const event = envelope('production.chapterRecord', {
						workId,
						chapterId,
						step: purpose,
						status,
						...(step.errorKind ? { errorKind: step.errorKind } : {}),
						...(step.errorMessage ? { detail: step.errorMessage } : {}),
						// 写/审稿/演出的步骤级运行身份（IPC-09）：终态 run_step 行的
						// step_id 即 journal workflow_id，运行记录抽屉按它与 journal
						// 持久记录去重对齐；draw 步骤在 journal 无归属，不带身份。
						...(purpose !== 'draw' ? { runId: step.stepId } : {}),
					})
					// 信封时间用步骤自身的诚实时刻（落定时间，缺失退回开始时间），
					// 不是重放当前时刻——重启后 runLog 整账重发，emission 时间会把
					// 全部历史记录压到重启瞬间，抽屉按 at 排的真实时间轴就塌了。
					event.at = new Date(step.endedAt ?? step.startedAt).toISOString()
					records.push(event)
					host.publish(event)
				})
			}
			host.publish(envelope('production.snapshot', status))
		}
		const chapterSteps: ProductionWorker = host.stages
			? {
					...worker,
					...(host.stages.includes('writing') ? {} : { write: async () => {} }),
					...(host.stages.includes('review') ? {} : { review: async () => {} }),
					...(host.stages.includes('art')
						? {}
						: {
								stage: async () => [],
								draw: async () => ({ status: 'drawn' }),
							}),
				}
			: worker
		const queue = new ChapterScheduler(data, chapterSteps, {
			imageConcurrency: models.image.concurrency,
			imageBudget: (id) => chapterImageBudget(data, id, host.currentBudget()),
			// 确认点 2 开关（confirmFirstChapter）随发布现读作品设置
			// （visual-direction 任务 06，W7）：调度器是同步热点，不挂资源锁；
			// work.json 的写入是原子 rename（writeFile 先落临时文件再换名），
			// 同步读到的永远是一份完整文件。旧工程的 settings 里可能还有
			// 已删除的 confirmWithReferences 而没有 confirmFirstChapter，
			// 缺席一律按默认开（与迁移映射一致）；读失败不阻断发布。
			confirmFirstChapter: (id) => {
				if (id !== workId) return true
				try {
					const document = JSON.parse(
						readFileSync(
							join(project.root, projectFiles.work(volumeId, workId).path),
							'utf8',
						),
					) as { settings?: { confirmFirstChapter?: unknown } }
					return document.settings?.confirmFirstChapter !== false
				} catch {
					return true
				}
			},
			onChange: emit,
			onPublish: (publishedWorkId, chapterId) =>
				host.notify?.chapterChanged(publishedWorkId, chapterId, 'republish'),
			slot: {
				workId,
				granted: () => host.workQueue.granted(workId),
				enqueueFirst: () => host.workQueue.enqueueFirst(workId),
			},
		})
		scheduler = queue
		host.schedulers.add(queue)
		host.workQueue.attach(workId, {
			read: () =>
				admitted
					? readQueueWork(
							data,
							{
								link,
								title: work.title,
								projectDir: project.root,
							},
							queuePreparation(),
						)
					: null,
			busy: () => queue.busy,
			wake: () => queue.wake(),
			// Persisted queue order (QUE-2): positions live in the work row of
			// the project database and survive restarts.
			position: () =>
				(
					data
						.prepare('SELECT queue_pos AS pos FROM work WHERE work_id = ?')
						.get(workId) as { pos: number } | undefined
				)?.pos,
			move: (position) => {
				data
					.prepare('UPDATE work SET queue_pos = ? WHERE work_id = ?')
					.run(position, workId)
			},
		})
		async function refresh(emitOnInvalidation = false) {
			const next = await settings()
			host.checkOpen()
			setModels(next)
			artOptions.main = next.main
			artOptions.portrait = next.portrait
			artOptions.fast = next.fast
			artOptions.visual = next.visual
			artOptions.image = next.image
			currentImageModel = imageModelIdentity(next.image)
			// 图片模型变更时清掉旧模型留下的「已放弃自动重试」标记与陈旧失败计数；
			// 保留 emptyCostumeGroups 中的空组占位，界面仍可见手动重画入口。
			const cleared = clearStaleGroupFailures(
				project,
				workId,
				currentImageModel,
			)
			for (const { cardId, costumeId } of cleared)
				workbenchFailed.delete(`${cardId}/${costumeId}`)
			// 同步换上新读出的 work：作品设置（输出分辨率等）对还没开始的
			// 任务生效，进行中的任务不受影响（PRD-7）。与 settings() 一样
			// 在 settings: 资源锁下读，与写回同一粒度。
			setWork(
				await withResourceLock(project, `settings:${workId}`, () =>
					project.read(projectFiles.work(volumeId, workId)),
				),
			)
			queue.setImageConcurrency(next.image.concurrency)
			if (
				emitOnInvalidation &&
				admitted &&
				cleared.length &&
				!host.shutdown.signal.aborted
			)
				emit()
		}
		/**
		 * 工作台候选/主视觉的展示副本：数据库行记的是工程内路径
		 * （`candidates/characters/...`、`assets/style/main-visual.webp`）——那是
		 * 持久真相，重画/恢复/安装都经 DB 解析回工程内路径，绝不动它。但
		 * `novelive://cache` 协议只服务 userData 缓存目录，工程内文件直接当
		 * cachePath 返回会全部 404。与关注候选（attentionCopyMemo）同一份
		 * 内容寻址复制：快照投影把 cachePath 重写成缓存副本路径，按内容哈希
		 * 命名、每会话记忆化，重复发快照零成本。文件缺失时返回 undefined，
		 * 投影留工程内原值（其余失败照常传播）。
		 *
		 * 记忆键带文件 mtime+size：首批候选是确定性路径（costume-1.webp——
		 * 重画补齐缺失文件、安装覆盖写都复用同一路径），内容变了键就变，
		 * 旧哈希副本不会把过时图片喂给界面。
		 */
		const workbenchCopyMemo = new Map<string, string>()
		function workbenchDisplayCopy(path: string): string | undefined {
			// 记忆键语义与 bible.get 参考图投影共用（cache-copy.ts 的模块注释
			// 记了键形状与「只记成功复制」的理由）；候选恒为 .webp，参考图
			// 投影才是按 extname 的那一侧。
			return contentCopySync(
				workbenchCopyMemo,
				host.cacheDir,
				join(project.root, path),
				path,
				'.webp',
			)
		}
		/**
		 * 视觉设定工作台快照（契约 task06/contract.md §4，替换固定 3 主视觉的
		 * 确认点 1 契约）：卡、放行门、画风来源与每组候选版本全部出自工程数据库
		 * （readWorkbenchState），重启后快照不丢；主视觉文件沿用
		 * `assets/style/main-visual.webp` 的消费路径。工作台只在准备阶段注册过卡
		 * 之后才出现——没有视觉阶段的作品 visual 恒为 null。
		 */
		function workbenchVisual(): ProductionSnapshot['visual'] {
			const state = readWorkbenchState(project, workId)
			if (!state.cards.length) {
				// 卡行为空时工作台通常不存在——例外是继承画风的续卷：它不
				// 注册自己的画风卡（系列级事实不是工作台行），但闸门事实
				// （继承即定稿）必须在快照里可见。会话内状态在重启后丢失，
				// 可视化边界由持久行推导：任何版本/候选行、或准备的视觉弧
				// 真正跑过（state.ts preparationReachedVisualStages——停在/
				// 失败在预读/综合文本阶段的准备一行视觉单元都没跑，不算；
				// 队列 visualPending 投影共用同一边界）才算视觉活动发生过。
				const persisted = readPreparationState(project, workId)
				const visualActivity =
					state.groups.length > 0 ||
					(persisted !== undefined &&
						preparationReachedVisualStages(project, workId, persisted)) ||
					// 准备完成行被清理/还没写时，开工本身（章节行已提交）也
					// 证明视觉阶段发生过——章节行只在闸门成立后提交。
					project.database
						.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
						.get(workId) !== undefined
				if (!visualActivity) return null
			}
			const costumeNames = new Map<string, string>()
			const characterNames = new Map<string, string>()
			for (const character of bibleCharacters) {
				characterNames.set(character.id, character.name)
				for (const costume of character.costumes ?? [])
					costumeNames.set(`${character.id}/${costume.id}`, costume.description)
			}
			// 主视觉探测走绘制落盘的同一份路径判定（GAP 1）：画风继承/系列级
			// 条目画在项目根，作品级兜底画风画在作品目录——只探测项目根的
			// 旧写法会让后者的 mainVisual 永远不出现。existsSync 与准备阶段
			// 其余文件探测同一路径（statFile 是 async，同步调用会把拒绝的
			// promise 丢给运行时）。
			const mainVisualExists =
				mainVisualFile !== undefined &&
				existsSync(join(project.root, mainVisualFile.path))
			const groupFailures = new Map(
				readGroupFailures(project, workId).map((failure) => [
					`${failure.cardId}/${failure.costumeId}`,
					failure,
				]),
			)
			const groupRuntimeFields = (key: string) => {
				const failure = groupFailures.get(key)
				const failed = workbenchFailed.get(key)
				return {
					...(failed ? { failed } : {}),
					...(failure
						? {
								autoRetryGivenUp: {
									reason: failure.reason,
									message: failure.message,
								},
							}
						: {}),
					...(regenerating?.key === key ||
					(sampleBatch !== undefined && key === 'style/sample')
						? {
								drawing: true as const,
								...(regenerating?.key === key && regenerating.error
									? { error: regenerating.error }
									: {}),
							}
						: lastRedrawError?.key === key
							? { error: lastRedrawError.error }
							: {}),
				}
			}
			return {
				cards: state.cards.map((card) => ({
					...card,
					// 「改回草稿会让多少图过期」的计数（契约 visual.cards[].staleCount）：
					// 与 reopenCard 实际翻的 asset 行同一查询，快照每次现查——
					// 开工前没有 asset 行时如实为 0，确认对话框走无计数文案。
					staleCount: reopenStaleCount(project, workId, card.cardId),
					// 设定集角色名投影上卡（契约 visual.cards[].characterName）：
					// 卡还没有任何候选组时名字也不能消失——组的 characterName
					// 只在组存在时可查。
					...(card.kind === 'character' && characterNames.has(card.cardId)
						? { characterName: characterNames.get(card.cardId) }
						: {}),
				})),
				gates: state.gates,
				style: styleSourceInfo,
				groups: [
					...state.groups.map((group) => ({
						cardId: group.cardId,
						costumeId: group.costumeId,
						...(costumeNames.has(`${group.cardId}/${group.costumeId}`)
							? {
									costumeName: costumeNames.get(
										`${group.cardId}/${group.costumeId}`,
									),
								}
							: {}),
						...(characterNames.has(group.cardId)
							? { characterName: characterNames.get(group.cardId) }
							: {}),
						versions: group.versions.map((version) => ({
							...version,
							// cachePath 投影成内容寻址的缓存副本路径（`production/<sha256>
							// .webp`）：数据库行仍是工程内持久真相，重画/恢复/安装经 DB
							// 解析它从不动；快照里这条路径只服务 `novelive://cache` 的
							// 资源 URL（与关注候选/asset() 同一份复制语义）。文件缺失时
							// 留工程内原值——界面该格 404 而已，投影不为展示丢数据。
							candidates: version.candidates.map((candidate) => {
								const copy = workbenchDisplayCopy(candidate.cachePath)
								return copy ? { ...candidate, cachePath: copy } : candidate
							}),
						})),
						...(group.current ? { current: group.current } : {}),
						...groupRuntimeFields(`${group.cardId}/${group.costumeId}`),
					})),
					// 首批样张在飞时组还没有任何版本行（落库在绘制完成后）——
					// 界面「画几张画风样张」的 busy 状态依赖 drawing 标记，补一个
					// 空版本组的投影：versions 空数组是契约合法形状，绘制完成
					// 落库后组自然换成真实行。
					...(sampleBatch !== undefined &&
					!state.groups.some(
						(group) => group.cardId === 'style' && group.costumeId === 'sample',
					)
						? [
								{
									cardId: 'style',
									costumeId: 'sample',
									versions: [],
									...groupRuntimeFields('style/sample'),
								},
							]
						: []),
					// 整批失败/全废的造型组（数据库没有版本行，task06-d）：
					// 空版本 + failed 计数补进投影，界面才能渲染重试入口——
					// 空组被快照省略等于候选批次黑洞。重启后 emptyCostumeGroups
					// 清空：恢复批次在飞时这些组还没有行，但批次自己会补画，
					// 落定后要么有真实版本、要么由重跑重新补进这个集合。
					// 与样张在飞组同一形状（versions 空数组是契约合法形状）。
					...[...emptyCostumeGroups]
						.filter((key) => {
							if (sampleBatch !== undefined && key === 'style/sample')
								return false
							const [cardId, costumeId] = key.split('/')
							return !state.groups.some(
								(group) =>
									group.cardId === cardId && group.costumeId === costumeId,
							)
						})
						.map((key) => {
							const [cardId, costumeId] = key.split('/')
							return {
								cardId,
								costumeId,
								...(costumeNames.has(key)
									? { costumeName: costumeNames.get(key) }
									: {}),
								...(characterNames.has(cardId)
									? { characterName: characterNames.get(cardId) }
									: {}),
								versions: [],
								...groupRuntimeFields(key),
							}
						}),
				],
				notes: state.notes,
				...(mainVisualExists && mainVisualFile
					? {
							mainVisual: {
								cachePath:
									workbenchDisplayCopy(mainVisualFile.path) ??
									mainVisualFile.path,
								createdAt: mainVisualFile.drawnAt,
							},
						}
					: mainVisualJob
						? { mainVisualPending: true as const }
						: {}),
			}
		}
		// 设定集角色与画风来源的会话内缓存：快照的名称/来源查询用，
		// 准备阶段与 refresh 重读，会话开启时装载一次。
		let bibleCharacters: ArtBible['characters'] = []
		let styleSourceInfo: NonNullable<ProductionSnapshot['visual']>['style'] = {
			sourceKind: 'none',
			reason: '',
		}
		async function refreshVisualInfo() {
			const bible = (await productionBible(project, volumeId, workId)).art
			bibleCharacters = bible.characters
			const source = bible.style.source
			// 库来源画风：把库 id 翻译成界面能显示/链接的三个字段——
			// styleId 永远透出（链接 /styles/<id>），sourceLabel 用库条目的
			// 人类显示名（绝不透裸 id），库条目被删/读不出时 styleMissing 替代
			// sourceLabel 让界面按「画风已不在库中」呈现而不是沉默。
			let library: { label?: string; missing?: true } = {}
			if (source?.kind === 'library') {
				try {
					const record = await createStyleLibraryStore(
						join(host.dataDir, 'styles'),
					).get(source.styleId)
					library = { label: record.name }
				} catch {
					library = { missing: true }
				}
			}
			styleSourceInfo = {
				sourceKind: source?.kind ?? 'none',
				...(source?.kind === 'library' ? { styleId: source.styleId } : {}),
				...(library.label !== undefined ? { sourceLabel: library.label } : {}),
				...(library.missing ? { styleMissing: true as const } : {}),
				reason:
					source?.kind === 'library'
						? '创作者在画风库指定的画风'
						: source?.kind === 'illustration'
							? '没有另外指定画风，用原作的彩色插图'
							: source?.kind === 'sample'
								? '用书中主要角色画的画风样张'
								: '没有参考图，画风会偏 AI 默认',
				...(bible.style.noReferenceImage
					? { noReferenceImage: true as const }
					: {}),
			}
		}
		/**
		 * 画风定稿后的主视觉后台绘制（spec：只用于作品主色与书库封面，
		 * 不决定画风）。失败只记日志、不阻塞定稿——快照没有 mainVisual；
		 * v1 不定义主视觉重画命令（contract.md Revision (s2) §3）。
		 */
		function launchMainVisual(force = false) {
			if (mainVisualJob) return
			const job = (async () => {
				try {
					const bible = (await productionBible(project, volumeId, workId)).art
					const ctx = createArtContext(project, {
						...artOptions,
						signal: host.shutdown.signal,
					})
					// 路径判定先于绘制：文件已存在时（非重画）drawMainVisual 零成本
					// 收敛，快照同样需要路径报告已落盘的主视觉。
					const path = await mainVisualPath(ctx, bible)
					await drawMainVisual(ctx, bible, force ? { force: true } : undefined)
					const absolute = join(project.root, path)
					const mtime = existsSync(absolute)
						? Math.max(0, Math.floor(statSync(absolute).mtimeMs))
						: Date.now()
					mainVisualFile = {
						path,
						drawnAt: Math.max((mainVisualFile?.drawnAt ?? 0) + 1, mtime),
					}
					if (existsSync(absolute)) {
						try {
							const bytes = await project.readFile(path)
							await applyDerivedAccent(project, volumeId, workId, bytes)
						} catch (accentError) {
							console.error(`主视觉提取主色失败（${workId}）`, accentError)
						}
					}
				} catch (error) {
					console.error(`主视觉绘制失败（${workId}）`, error)
				} finally {
					mainVisualJob = undefined
					if (!host.shutdown.signal.aborted) emit()
				}
			})()
			mainVisualJob = job
		}
		/**
		 * 定稿副作用（契约 §7）：画风定稿触发主视觉；放行条件首次成立时
		 * 提交章节行并立即从 confirm_visual 恢复——第一章自动开工，不等
		 * 任何确认（「触发开工的那次定稿弹确认」只是界面提示，不是闸门）。
		 * 章节行只在这一刻提交：开工前不存在行，派发循环的定稿门禁在
		 * 开工后逐图判定。wake 重踢派发：角色定稿放行的图不等下一次事件。
		 */
		async function afterCardFinalized(cardId: string) {
			let launched:
				| { controller: AbortController; done: Promise<void>; error?: unknown }
				| undefined
			if (cardId === 'style') {
				launchMainVisual(styleRedrawPending)
				styleRedrawPending = false
				// 画风经命令定稿（默认 autoFinalize 关）时准备阶段的首批
				// 造型候选从来没画过——候选是角色定稿与开工的前提，在这里补。
				launched = launchFirstCostumeBatch()
			}
			if (
				firstChapterReady(project, workId) &&
				!data
					.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
					.get(workId)
			) {
				queue.start(workId, work.chapterIds)
				queue.confirmVisual(workId)
			}
			queue.wake()
			if (!host.shutdown.signal.aborted) emit()
			return launched
		}
		/**
		 * 把一组候选装成立绘基准：指定候选（缺省最新版第一张）经 install.ts
		 * installBase 覆盖写进 asset-registry 的 `<characterId>/<costumeId>
		 * /neutral`（条目缺失时自建——定稿时 neutral 往往还没登记，沿用旧
		 * confirmVisual 的语义），随后记录生效指针。顺序不可换：先装成功
		 * 再动指针，失败时历史与指针都不动。
		 */
		async function installCostumeCandidate(
			characterId: string,
			costumeId: string,
			pick?: { version: number; candidateIndex: number },
		) {
			const versions = readWorkbenchState(project, workId).groups.find(
				(group) =>
					group.cardId === characterId && group.costumeId === costumeId,
			)?.versions
			if (!versions?.length)
				throw new Error(
					`造型 ${characterId}/${costumeId} 没有任何候选版本，不能安装`,
				)
			// 缺省沿用生效指针：创作者在定稿前/两轮定稿之间用「用这张」
			// 指认的候选不能被（重）定稿冲回第一张——那会把创作者的选择
			// 无声吞掉。还没有任何指针（首次安装）时才退回最新版第一张。
			const target = pick ??
				readWorkbenchState(project, workId).groups.find(
					(group) =>
						group.cardId === characterId && group.costumeId === costumeId,
				)?.current ?? {
					version: versions[versions.length - 1].version,
					candidateIndex: 1,
				}
			const candidate = resolveVersionCandidate(project, workId, {
				cardId: characterId,
				costumeId,
				version: target.version,
				candidateIndex: target.candidateIndex,
			})
			await installBase(
				createArtContext(project, artOptions),
				`${characterId}/${costumeId}/neutral`,
				candidate.cachePath,
			)
			markCurrentVersion(project, workId, {
				cardId: characterId,
				costumeId,
				version: target.version,
				candidateIndex: target.candidateIndex,
			})
		}
		/**
		 * 画风定稿：条目转 confirmed 并写入参考图。参考图优先用向导/视觉想法的
		 * 创作者供图（过滤裁切标记为黑白的插图——黑白只作人物参考，调研
		 * Settled 3）；没有供图时沿用既有画风来源（画风库绑定/原作彩图/兜底
		 * 样张都已在 references 里），只转状态。系列级还没有确认画风时同步
		 * 写进系列 bible，后续作品直接继承（沿用 confirmSeriesVisual 的语义）。
		 */
		async function confirmSeriesStyleReferences() {
			const bible = (await productionBible(project, volumeId, workId)).art
			// 继承链的短路：条目已定稿且登记录已持久化时（继承画风的作品在
			// 准备里写过一次）不重复装配——但定稿事件（visualChanged）必须
			// 照常补发：admitVisual 的等待方靠它重查，短路不发等于把续卷
			// 重新关回闸门（幂等定稿的第二次也靠这条路径放行迟到者）。
			if (
				bible.style.status === 'confirmed' &&
				bible.style.references?.length
			) {
				host.visualChanged(project.root)
				return
			}
			const wizard = await readImportWizard(project)
			const cropIndex = await readIllustrationCropIndex(project)
			const cropEntries = new Map(
				(cropIndex?.illustrations ?? []).map((entry) => [entry.id, entry]),
			)
			// 黑白只作人物参考（调研 Settled 3）：插图副本按裁切索引的彩色
			// 标记过滤，拖入参考图同规则——索引里没有记录（解码失败等）的
			// 按彩色算，宁可多给不错杀（与 colourIllustrations 同一约定）。
			// 画风参考候选（spec「画风怎么定」+ 视觉想法的自动分类）：
			// 1. 入选插图副本——原作彩色插图本来就是画风来源第 2 档，含角色
			//    不影响它当画风参考（裁切照跑，人物参考另写进角色）；
			// 2. 视觉想法的拖入参考图里裁切一个书中角色都没认出的——认出的
			//    是人物参考（裁图已进角色 references），与画风参考互斥。
			const illustrationCopies = wizard.selectedIllustrations
				.filter((id) => cropEntries.get(id)?.colorMode !== 'mono')
				.map((id) => `source/references/${id}.png`)
			const uploadReferences = classifyVisualIdeaUploads(
				wizard.visualIdea.references,
				cropIndex,
			).style
			// 创作者上传的视觉想法参考图（visual-NN）绝不随作品包分发——
			// 它们多为第三方作品图，而 `source/` 原文可选随包导出
			// （spec「导出作品包不带用户上传的原图」）。定稿前先把它们按
			// 内容散列复制进 `assets/style/local/`（与画风库 originals
			// 同一约定：导出始终跳过这个目录，导入侧按缺失文件跳过、
			// 剩样本与描述继续出图），确认条目指向副本。复制与条目合进
			// 同一份 writeAuditedFiles 清单，要么一起落地要么一起不落地；
			// 复制按内容寻址、再写同字节，重跑幂等。原作插图副本不是
			// 用户上传，保持原路径引用、随原文导出选项走。
			const visualUploads = new Set(
				uploadReferences.filter((path) =>
					/^source\/references\/visual-\d+\.[^.]+$/.test(path),
				),
			)
			const copies = new Map<string, Uint8Array>()
			const localized = new Map<string, string>()
			const localizedPaths = new Set<string>()
			const missingUploads: string[] = []
			for (const path of visualUploads) {
				try {
					const bytes = await project.readFile(path)
					const digest = createHash('sha256')
						.update(bytes)
						.digest('hex')
						.slice(0, 16)
					const extension = /\.([a-z0-9]+)$/i.exec(path)?.[1] ?? 'png'
					const local = `assets/style/local/visual-${digest}.${extension.toLowerCase()}`
					copies.set(local, bytes)
					localized.set(path, local)
					localizedPaths.add(local)
				} catch (error) {
					if (!isFsError(error, 'ENOENT', 'ENOTDIR')) throw error
					// 丢失的上传文件不挡定稿：引用原地保留，出图侧与导入侧
					// 都按缺失文件跳过（validateStyleReferences / scrub 同一
					// 语义）——定稿动作不能拿一张早已丢掉的图要挟创作者。
					missingUploads.push(path)
				}
			}
			for (const path of missingUploads) visualUploads.delete(path)
			// 不再被本次定稿引用的旧复制散列文件一并清掉：重新定稿
			// （参考名单变了）后上一轮的复制只会占空间。它们与画风库
			// originals 的 local/ 文件按 visual-<散列> 前缀错开，绝不
			// 误删库绑定复制的原图；`references` 里仍引用旧 local 副本
			// 的既有确认条目走「bible.style.references?.length」分支，
			// 不经这段复制路径，不受影响。
			const liveCopies = new Set(copies.keys())
			const staleCopies = (
				await readdir(join(project.root, 'assets/style/local')).catch(
					(error: unknown) => {
						if (isFsError(error, 'ENOENT', 'ENOTDIR')) return [] as string[]
						throw error
					},
				)
			).filter(
				(file) =>
					/^visual-[0-9a-f]{16}\.[^.]+$/.test(file) &&
					!liveCopies.has(`assets/style/local/${file}`),
			)
			// 名单去重必须发生在改写到 local/ 之前：同一上传在清单里重复
			// 出现时只解析到同一个 local 副本，两条引用不会因为改写顺序
			// 一个改成一个没改成而分叉。
			const creatorReferences = [
				...new Set([...illustrationCopies, ...uploadReferences]),
			].map((path) => localized.get(path) ?? path)
			const references = bible.style.references?.length
				? bible.style.references
				: creatorReferences.length
					? creatorReferences.map((path) => ({
							path,
							description: '创作者提供的画风参考',
							// 复制进 assets/style/local/ 的上传引用标 origin
							// 'original'——与画风库绑定同一约定：origin 标记
							// 「用户上传的原图，绝不随作品包分发」这一事实。
							// 复制丢失的上传引用留在 source/references/ 原位，
							// 不带此标记（它们本来就随原文导出选项走）。
							...(localizedPaths.has(path)
								? { origin: 'original' as const }
								: {}),
						}))
					: undefined
			// 纯文字兜底（没有任何参考图）同样写 confirmed 条目——spec「画风
			// 怎么定」的末档：条目保留 noReferenceImage 与 source.kind 'none'，
			// references 留空。早退不写是 GAP 2 的根因：admitVisual 只认系列级
			// confirmed 条目，后卷的放行事件（visualChanged）又只在写入后触发，
			// 没有参考图的系列从此永远放不出续卷。条目本身不参考任何图，
			// 继承它的续卷画风来源照旧是纯文字兜底。
			const noReferences = !references?.length
			const { noReferenceImage, source, ...rest } = bible.style
			const chosen: Style = {
				...rest,
				// 纯文字兜底保留来源与标记（画风卡的「没有参考图」提示是创作者
				// 可见的事实）；有真实来源/参考时按原语义丢弃二者。
				...(noReferences
					? {
							...(source ? { source } : {}),
							...(noReferenceImage ? { noReferenceImage } : {}),
						}
					: source && source.kind !== 'none'
						? { source }
						: {}),
				status: 'confirmed',
				...(references?.length ? { references } : {}),
			}
			// 上传复制与条目写入同走 registry 锁：复制经 writeAuditedFiles
			// 的意图清单落盘（崩溃恢复后条目引用的复制一定真实存在），与
			// style-binding 的 commitStyleFiles 同一语义。
			const files = new Map<string, string | Uint8Array>(copies)
			await writeRegistry(createArtContext(project, artOptions), async () => {
				// 条目落盘沿用 persistOwnedEntries（与库绑定的补写、补充画风
				// 末档一致）：继承链里已存在同 id 条目时就地更新，否则落
				// 作品级，内容未变时跳过。复制与系列级继承写合进一份
				// writeAuditedFiles 清单，要么一起落地要么一起不落地——崩溃
				// 恢复后条目引用的复制一定真实存在（commitStyleFiles 同一
				// 语义）。
				await persistOwnedEntries(
					project,
					{ level: 'work', volumeId, workId },
					{ level: 'work', volumeId, workId },
					projectFiles.style,
					[chosen],
				)
				if (!(await approvedVisual(project))) {
					const seriesFile = projectFiles.style({ level: 'series' })
					const seriesDocument = await existing(() => project.read(seriesFile))
					files.set(
						seriesFile.path,
						encodeProjectDocument(seriesFile, {
							...seriesDocument,
							formatVersion,
							entries: [
								chosen,
								...(seriesDocument?.entries ?? []).filter(
									({ id }) => id !== chosen.id,
								),
							],
						}),
					)
				}
				if (files.size) await writeAuditedFiles(project, files, () => {}, true)
			})
			// 复制与条目已原子落地，现在清理上一轮定稿留下的失效散列复制——
			// 放在清单之后：清理失败只留孤儿文件，绝不会出现条目引用了已被
			// 删掉的复制。
			for (const file of staleCopies)
				await rm(join(project.root, 'assets/style/local', file), {
					force: true,
				})
			host.visualChanged(project.root)
		}
		/**
		 * 画风样张批次（spec「画风怎么定」末档 + 契约 §3）：(style, sample) 组
		 * 的异步出图——准备阶段纯文字兜底的首批与 finalizeCard 选中样张后的
		 * 补批共用。张数定死第一卷主要角色数（上界 4），多张样张才有得挑；
		 * 记版本后创作者经 redrawCandidates 带修改意见重画、finalizeCard 定稿
		 * 时把生效样张写成本作画风参考。失败按组记 error 透出快照（与重画
		 * 同一通道），绝不只 console。
		 */
		let sampleBatch:
			| {
					controller: AbortController
					done: Promise<void>
					error?: unknown
			  }
			| undefined
		function launchStyleSampleBatch(options: { count: number }): void {
			if (sampleBatch) return
			const controller = new AbortController()
			const signal = AbortSignal.any([controller.signal, host.shutdown.signal])
			const key = 'style/sample'
			if (lastRedrawError?.key === key) lastRedrawError = undefined
			let batch!: {
				controller: AbortController
				done: Promise<void>
				error?: unknown
			}
			const run = (async () => {
				try {
					const bible = (await productionBible(project, volumeId, workId)).art
					if (bible.style.references?.length) return // 已有真实参考：末档不成立
					const version = latestVersion(project, workId, 'style', 'sample') + 1
					const result = await drawStyleSampleBatch(
						createArtContext(project, { ...artOptions, signal }),
						bible,
						{
							version,
							count: options.count,
							firstVolumeChapters: work.chapterIds,
						},
					)
					if (result.candidates.length) {
						addCandidateVersion(project, workId, {
							cardId: 'style',
							costumeId: 'sample',
							entries: result.candidates.map((candidate) => ({
								cachePath: candidate.cachePath,
								source: 'batch' as const,
							})),
						})
						clearGroupFailure(project, workId, 'style', 'sample')
						emptyCostumeGroups.delete(key)
					} else if (result.failed > 0 && result.permanentFailure) {
						if (!latestVersion(project, workId, 'style', 'sample'))
							emptyCostumeGroups.add(key)
						markGroupPermanentFailure(project, workId, {
							cardId: 'style',
							costumeId: 'sample',
							reason: result.permanentFailure.reason,
							message: result.permanentFailure.message,
							failedCount: result.failed,
							modelKey: currentImageModel,
						})
					}
					if (result.failed) workbenchFailed.set(key, result.failed)
					else workbenchFailed.delete(key)
				} catch (error) {
					// 记录不吞：快照按组透出（创作者看得见「样张没画成」），
					// 后台无人等待的落定也留痕。中止不算失败。
					console.error(`画风样张批次失败（${workId}）`, error)
					if (!signal.aborted) {
						batch.error = error
						lastRedrawError = { key, error: visualErrorInfo(error) }
					}
				} finally {
					sampleBatch = undefined
					if (!host.shutdown.signal.aborted) emit()
				}
			})()
			batch = {
				controller,
				done: run.then(
					() => undefined,
					() => undefined,
				),
			}
			sampleBatch = batch
		}
		/**
		 * 重画/样张批次的失败透出形状：creatorCommandError 整理成 {code, message}
		 * 后快照按组携带——命令早已返回成功快照，失败只能经这条通道到达界面。
		 */
		function visualErrorInfo(error: unknown): {
			code: string
			message: string
		} {
			const failure = creatorCommandError(error)
			return { code: failure.code, message: failure.message }
		}
		/**
		 * 定稿一张卡并执行副作用（autoFinalize 与 finalizeCard 命令共用）：
		 * 角色卡逐造型安装生效候选；画风卡写 confirmed references 并触发
		 * 主视觉。finalizeCard 本身幂等，重复定稿在这里直接短路。
		 * 角色卡的造型全集从设定集传入 finalizeCard（契约 §3「每套造型都已
		 * 有候选」——缺任何一套 invalid_config，数据库不知道设定集的造型
		 * 列表，只能在这里对齐）。
		 */
		async function finalizeCardWithEffects(cardId: string) {
			if (isCardFinal(project, workId, cardId)) return
			if (cardId === 'style') {
				// 样张转正（spec「画风怎么定」末档：「选中的一张作为本作的画风
				// 参考」）：创作者在 (style, sample) 组里挑过样张（current 指针）
				// 且本作仍是纯文字兜底（没有真实参考图——有图时末档不成立，
				// 定稿只是确认状态）时，先把选中的样张经 chooseStyleSample 写进
				// bible/style.json（references + source 'sample'），再走统一的
				// 参考图确认。chooseStyleSample 复制样张到 assets/style/ 并清理
				// samples 探索目录——版本文件（candidates/style/sample/）是
				// 版本历史的持久真相，不动。
				const samplePick = readWorkbenchState(project, workId).groups.find(
					(group) => group.cardId === 'style' && group.costumeId === 'sample',
				)?.current
				if (samplePick) {
					const artBible = (await productionBible(project, volumeId, workId))
						.art
					// 创作者拒掉的参考（向导里后来勾掉/删掉）不该被样张定稿
					// 恢复——样张末档成立的条件是定稿此刻参考列表仍为空。
					if (!artBible.style.references?.length) {
						const picked = resolveVersionCandidate(project, workId, {
							cardId: 'style',
							costumeId: 'sample',
							version: samplePick.version,
							candidateIndex: samplePick.candidateIndex,
						})
						const sampleId = /\/([0-9a-f]{12})\.webp$/.exec(
							picked.cachePath,
						)?.[1]
						if (!sampleId)
							throw new Error(`画风样张候选路径无效：${picked.cachePath}`)
						await chooseStyleSample(
							project,
							{
								id: sampleId,
								path: picked.cachePath,
								characterId: artBible.characters[0]?.id ?? '',
							},
							{
								scope: { level: 'work', volumeId, workId },
								readScope: { level: 'work', volumeId, workId },
								// visual lane 的兜底条目经常根本没落盘（productionBible
								// 的内存兜底链）：把它显式传入——它就是样张要写进去
								// 的那条，bible 文件里查不到不是拒绝的理由。
								baseStyle: artBible.style,
							},
						)
						await refreshVisualInfo()
					}
				}
				finalizeCard(project, workId, cardId)
				await confirmSeriesStyleReferences()
			} else {
				const bible = (await productionBible(project, volumeId, workId)).art
				const character = bible.characters.find(({ id }) => id === cardId)
				finalizeCard(
					project,
					workId,
					cardId,
					(character?.costumes ?? []).map((costume) => costume.id),
				)
				const costumes = readWorkbenchState(project, workId)
					.groups.filter((group) => group.cardId === cardId)
					.map((group) => group.costumeId)
				for (const costumeId of costumes)
					await installCostumeCandidate(cardId, costumeId)
			}
			const launched = await afterCardFinalized(cardId)
			if (cardId === 'style') {
				// 样张补齐：定稿把生效样张写成了本作参考（chooseStyleSample）时
				// 末档不再成立，无需补；仍是纯文字兜底且样张组为空/被清空时补
				// 一批——创作者总要在一批真实样张里挑，而不是面对空组。
				if (sampleBatch) await sampleBatch.done
				if (
					!latestVersion(project, workId, 'style', 'sample') &&
					!hasGroupFailure(project, workId, 'style', 'sample')
				) {
					const bible = (await productionBible(project, volumeId, workId)).art
					if (!bible.style.references?.length) {
						const count = bible.characters.filter(
							(character) =>
								character.major &&
								character.firstSeenChapter === work.chapterIds[0],
						).length
						if (count) launchStyleSampleBatch({ count: Math.min(count, 4) })
					}
				}
				// 定稿命令的烧账确定性：主视觉与首批补画虽是后台形状
				// （快照的 mainVisualPending 正好覆盖在飞窗口），但定稿
				// 命令必须在它们落定后才算完成——否则命令返回后再量
				// 「什么都不再烧」的调用方会抓到还在半空的画图请求。
				// 失败照常传播：首批补画是准备腿自己的出图单元，它的
				// 爆炸就是准备失败（持久行记 failed，显式继续重跑收敛），
				// 吞掉它会让炸掉的腿报成 done。主视觉则按契约 s2 §3
				// 永不阻塞定稿——它内部已 catch 干净，这里只等落定。
				// 批次句柄由 afterCardFinalized 同步捕获返回：批次的
				// finally 在落定时把 firstBatch 清零，事后再读会拿到
				// undefined，跳过整个落定+再抛——炸掉的批次就此被吞。
				if (mainVisualJob) await mainVisualJob.catch(() => {})
				if (launched) {
					await launched.done
					if (launched.error !== undefined) throw launched.error
				}
			}
		}
		/**
		 * 出图后端共享的模型与范围配置：与 chapterWorker 同一个 art context
		 * 参数面（主视觉与候选批次都经它现造 context；命令批次在调用处
		 * 并联自己的停止控制器）。
		 */
		const artOptions = {
			main: models.main,
			portrait: models.portrait,
			fast: models.fast,
			visual: models.visual,
			image: models.image,
			replay: projectReplay,
			imageGenerationReplay: projectReplay,
			resolution: work.settings.outputResolution,
			readScope: { level: 'work' as const, volumeId, workId },
			scope: { level: 'work' as const, volumeId, workId },
		}

		/**
		 * Write the crop pass's per-character reference pair into the bible
		 * (spec「插图人物参考」): every recognized character keeps exactly one
		 * full-body and one face reference, each naming the source illustration
		 * in its description. Characters the model never recognized keep no
		 * illustration reference at all — the whole page is never a substitute.
		 *
		 * The merge preserves every non-crop reference the entry already
		 * carries (creator uploads, references written by an earlier volume's
		 * synthesis): crop entries are exactly the references whose path
		 * points into `source/imports/illustrations/crops/`, so re-running
		 * replaces only the previous crop entries and never duplicates or
		 * drops creator-owned ones. Ordering is a hard contract, not a
		 * coincidence: `characterDesignReference` (pipeline/art/drawing.ts)
		 * reads `references[0]` as the identity reference for every costume
		 * and sprite the pipeline draws, so the full-body crop MUST stay
		 * first, the face crop second, and preserved references follow after
		 * — a reorder silently switches every drawn identity reference to a
		 * face close-up or a creator upload.
		 *
		 * Entries identical to what is already persisted are skipped by the
		 * ownership diff, so rewriting after a restart costs nothing.
		 *
		 * Returns the bible character list with the new references applied, so
		 * the caller's candidate batch draws with the same identity reference
		 * the persisted bible carries.
		 */
		async function writeCropReferences(
			index: IllustrationCropIndex,
			characters: ArtBible['characters'],
		): Promise<ArtBible['characters']> {
			const updated = new Map<string, ArtBible['characters'][number]>()
			for (const crop of index.characters) {
				const character = characters.find(({ id }) => id === crop.characterId)
				if (!character) continue
				const entry = {
					...character,
					references: [
						{
							path: crop.bodyCropPath,
							description: `${crop.sourceIllustrationId} · 全身参考`,
						},
						{
							path: crop.faceCropPath,
							description: `${crop.sourceIllustrationId} · 脸部参考`,
						},
						...(character.references ?? []).filter(
							(reference) =>
								!reference.path.startsWith(
									'source/imports/illustrations/crops/',
								),
						),
					],
				}
				updated.set(character.id, entry)
			}
			// 设定集角色按 id 分文件持久化在系列层级（与合成同一所有权）；文件
			// 里是整个条目的数组版本，重写单个角色即写回该角色的完整条目。
			for (const [id, entry] of updated) {
				const file = projectFiles.character({ level: 'series' }, id)
				const current = await existing(() => project.read(file))
				if (
					current?.entries.length === 1 &&
					JSON.stringify(current.entries[0]) === JSON.stringify(entry)
				)
					continue
				await project.write(file, { formatVersion, entries: [entry] })
			}
			if (!updated.size) return characters
			return characters.map(
				(character) => updated.get(character.id) ?? character,
			)
		}

		/**
		 * 补画缺口判定的唯一真源（批次范围与恢复探针共用，两者不能发散）：
		 * 已注册工作台角色卡逐角色逐套造型检查——任一造型没有任何候选
		 * 版本（latestVersion 为 0）即缺口。批次缺失测试是逐组的（一组
		 * 落了另一组没落的崩溃半截面也是缺口），探针按同一份判定决定
		 * 要不要重启批次。造型全集取设定集（注册卡覆盖不了设定集编辑的
		 * 新增造型——那不是崩溃形状，是新的工作）；设定集读不出来
		 * （准备期 bible 还没合成）时没有缺口可算。
		 */
		async function missingCostumeUnits(
			cards: readonly WorkbenchCard[],
		): Promise<{ characterId: string; costumeId: string }[]> {
			const characters = cards.filter((card) => card.kind === 'character')
			if (!characters.length) return []
			let bible: ArtBible
			try {
				bible = (await productionBible(project, volumeId, workId)).art
			} catch {
				return []
			}
			const missing: { characterId: string; costumeId: string }[] = []
			for (const card of characters) {
				const character = bible.characters.find(
					(entry) => entry.id === card.cardId,
				)
				for (const costume of character?.costumes ?? [])
					if (
						!latestVersion(project, workId, card.cardId, costume.id) &&
						!hasGroupFailure(project, workId, card.cardId, costume.id)
					)
						missing.push({ characterId: card.cardId, costumeId: costume.id })
			}
			return missing
		}

		/**
		 * 「第一章出场」的单一判定（卡注册与补画排序共用）：major 且首次
		 * 出场章就是整卷第一章。`chapterIds.includes` 的「在本书里出场」对
		 * 任何主要角色都成立——按它判定会把后出场的主要角色也算成首章
		 * 角色：首章开工闸门被堵、「其余角色」分组恒空、派发层逐角色门禁
		 * 无卡可拦（只有在册的卡才拦图）。
		 */
		function firstChapterCharacter(
			character: ArtBible['characters'][number],
			chapterIds: readonly string[],
		) {
			return character.major && character.firstSeenChapter === chapterIds[0]
		}
		/**
		 * 工作台角色卡注册的单一入口（两个注册调用点共用）：每个主要角色
		 * 都注册——第一章出场的标 firstChapter: true，其余主要角色标
		 * firstChapter: false（判定见 firstChapterCharacter）。非主要角色
		 * 不注册：规格只把主要角色放进工作台。
		 */
		function workbenchCharacterCards(characters: ArtBible['characters']) {
			return characters
				.filter((character) => character.major)
				.map((character) => ({
					cardId: character.id,
					kind: 'character' as const,
					firstChapter: firstChapterCharacter(character, work.chapterIds),
				}))
		}
		/**
		 * Run the crop pass over the wizard's selected illustrations (spec
		 * 「插图裁切」): after screening, the vision model boxes every
		 * recognizable character on each selected illustration and the pass
		 * crops one full-body and one face reference per character. Cropping
		 * is origin-agnostic — EPUB and uploaded illustrations share the one
		 * path — and the whole page is never a person reference again.
		 *
		 * The pass is journaled per image and deterministic in its inputs, so
		 * the crop-bearing entity cards are normally already re-authored by
		 * the time the visual lane runs: the preparation driver runs this
		 * same pass right after the volume's first synthesis and re-runs the
		 * volume synthesis once over the crop-bearing characters (see
		 * `prepareSeries`' `cropPass` hook). The visual lane still invokes it
		 * here because it consumes the index for references and candidate
		 * identity — the rerun converges at zero cost through the journal.
		 * Both invocations serialize on the project-wide `illustration-crops`
		 * resource lock, so a stop/restart overlapping the preparation's own
		 * pass can never box the same illustration twice.
		 *
		 * Failure degrades exactly like screening: the characters simply have
		 * no illustration references and preparation continues, while
		 * cancellation and spend-budget refusals propagate as hard stops.
		 */
		async function runCropPass(
			bible: ArtBible,
			signal: AbortSignal,
			concurrency: number,
			progress?: PreparationProgress,
		): Promise<IllustrationCropIndex | undefined> {
			const { roster, characterIds } = knownCharacterRoster(bible.characters)
			try {
				return await withResourceLock(project, 'illustration-crops', () =>
					withUsage(project, workId, 'draw', async () => {
						// 进度的总数在锁内按导入报告现算：入选插图 + 视觉想法拖入
						// 参考图，与 cropSelectedIllustrations 实际展开的输入同一口径
						// ——begin 时总数还没数出来，之前整场「插图筛选 0 项」。
						const report = (await project.read(
							projectFiles.importReport,
						)) as WizardReport
						const inputs =
							(report.illustrations ?? []).filter(({ id }) =>
								(report.selectedIllustrations ?? []).includes(id),
							).length + visualIdeaReferences(report).length
						progress?.setTotal('screening', inputs)
						return await cropSelectedIllustrations(
							project,
							JSON.stringify(bible),
							roster,
							() => host.config.resolveRoleModel('illustration-screening'),
							{
								replay: projectReplay,
								signal,
								concurrency,
								...(progress
									? { onProgress: () => progress.advance('screening') }
									: {}),
							},
							characterIds,
						)
					}),
				)
			} catch (error) {
				if (error instanceof SpendBudgetError) throw error
				signal.throwIfAborted()
				console.error('插图人物裁切失败', error)
				return undefined
			}
		}
		/**
		 * 准备阶段的造型候选批次（视觉设定工作台，contract.md Revision (s2)）：
		 * 第一章主要角色逐套造型各画首批候选，版本与卡状态写工程数据库。
		 * 画风定稿才排造型候选（spec 门禁）——autoFinalize 关、画风未定稿时
		 * 本步跳过（不画不等）：候选是创作者定稿画风后在工作台触发的重画，
		 * 准备阶段烧钱之前先收意图。批次的文件存在性检查使重跑零成本收敛，
		 * 已落库的版本不重复登记。
		 */
		// 画风定稿后补画的造型候选首批（在飞任务的句柄与中止控制器）：
		// production.stop 与关机信号一起中止——停止作品后不再烧钱。
		let firstBatch:
			| { controller: AbortController; done: Promise<void>; error?: unknown }
			| undefined
		/**
		 * 画风定稿后经任何路径（命令定稿、自动定稿、重开再定稿）触发一次
		 * 造型候选首批补画：只画还没有候选版本的组——首章主要角色在前，
		 * 其余已注册工作台角色在后（spec「画风定稿才画造型候选」的补画路径：
		 * 准备阶段跑在画风定稿之前时，候选由这里补）。与重画命令同一异步
		 * 形状：任务在后台出图，快照先返，完成后 emit 再推。在飞守卫使
		 * 重复定稿（幂等路径已在 finalizeCardWithEffects 短路，重开再定稿
		 * 会再次到达这里）不会叠出第二个批次。
		 */
		function launchFirstCostumeBatch():
			| { controller: AbortController; done: Promise<void>; error?: unknown }
			| undefined {
			if (firstBatch) return firstBatch
			const controller = new AbortController()
			const signal = AbortSignal.any([controller.signal, host.shutdown.signal])
			// batch 在 run 启动后同步填充：catch 最早在首个 await 落定后
			// 才执行（至少一个微任务），那时赋值早已完成——闭包捕获的是
			// 变量本身。非空断言只在声明处出现一次。
			let batch!: {
				controller: AbortController
				done: Promise<void>
				error?: unknown
			}
			const run = (async () => {
				try {
					const bible = (await productionBible(project, volumeId, workId)).art
					const cropIndex = await readIllustrationCropIndex(project)
					const registered = readWorkbenchState(project, workId).cards.filter(
						(card) => card.kind === 'character',
					)
					const roster = bible.characters.filter((character) =>
						registered.some((card) => card.cardId === character.id),
					)
					// 「第一章出场」与 workbenchCharacterCards 同一判定（首次出场
					// 章就是整卷第一章）：includes 的「在本书里出场」对任何主要角色
					// 都成立，后出场角色会被错排进首章梯队。
					const ordered = [
						...roster.filter((character) =>
							firstChapterCharacter(character, work.chapterIds),
						),
						...roster.filter(
							(character) => !firstChapterCharacter(character, work.chapterIds),
						),
					]
					// 重跑/崩溃恢复按组现算缺口：没有任何候选版本的组才进范围
					// （runCostumeBatches 内部同一存在性判定再兜一层）——批次重跑
					// 只补缺失单元，已落盘文件经出图通道的文件存在性检查零成本
					// 复用，版本行绝不重复登记。缺口判定与恢复探针共用同一个
					// missingCostumeUnits：探针看到缺口才会启动批次，批次对探针
					// 没看到的组绝不画——两边不可能发散。
					const missing = new Set(
						(await missingCostumeUnits(registered)).map(
							(unit) => `${unit.characterId}/${unit.costumeId}`,
						),
					)
					const missingCharacters = ordered.filter((character) =>
						(character.costumes ?? []).some((costume) =>
							missing.has(`${character.id}/${costume.id}`),
						),
					)
					// 全部注册角色都已有候选时整批短路——重开再定稿而候选齐全
					// 不烧钱（画风重开要烧的是创作者明确触发的重画命令）。
					if (!missingCharacters.length) return
					await runCostumeBatches(bible, cropIndex, signal, missingCharacters)
				} catch (error) {
					// 记录不吞：失败写进批次句柄，同步等落定的调用方
					// （finalizeCardWithEffects）原样再抛——准备腿里的首批补画
					// 爆炸就是准备失败（持久行记 failed）；后台火忘路径无人
					// 等待，记录只是留痕。中止不算失败：signal.aborted 时错误
					// 不记，停止/关机路径照旧的干净落定。
					console.error(`造型候选首批补画失败（${workId}）`, error)
					if (!signal.aborted) batch.error = error
				} finally {
					firstBatch = undefined
					if (!host.shutdown.signal.aborted) emit()
				}
			})()
			batch = {
				controller,
				done: run.then(
					() => undefined,
					() => undefined,
				),
			}
			firstBatch = batch
			return batch
		}
		/**
		 * 中止并等完所有在飞的工作台出图任务（重画命令批次 + 首批补画）：
		 * production.stop 与服务 close 共用——close 关掉工程数据库之前
		 * 必须让这些写任务落定，否则任务在测试拆卸/应用退出后仍写候选
		 * 目录（ENOTEMPTY 竞态）或往已关闭的数据库建行。
		 * groupKey（cardId/costumeId）提供时只中止该组的重画批次（视觉
		 * 工作台造型区「停止」的逐组语义），其余在飞任务不受影响。
		 */
		async function abortWorkbenchJobs(groupKey?: string) {
			if (regenerating && (!groupKey || regenerating.key === groupKey)) {
				regenerating.controller.abort()
				await regenerating.done.catch(() => {})
			}
			if (groupKey) return
			if (firstBatch) {
				firstBatch.controller.abort()
				await firstBatch.done.catch(() => {})
			}
			if (sampleBatch) {
				sampleBatch.controller.abort()
				await sampleBatch.done.catch(() => {})
			}
		}
		async function runCostumeBatches(
			cropBible: ArtBible,
			cropIndex: IllustrationCropIndex | undefined,
			signal: AbortSignal,
			scope?: readonly ArtBible['characters'][number][],
		) {
			// 首批补画（scope 传入时）跑在准备阶段结束之后：livePreparation()
			// 仍解析到同一个共享跑的进度对象，若沿用它的 candidates 阶段，
			// 重入 begin 会卡死准备腿（同一阶段两次 begin 的状态机不许）。
			// 补画不报进准备进度——它是定稿副作用，不是准备单元。
			const live = scope ? undefined : livePreparation()
			const firstChapterCharacters = cropBible.characters.filter(
				(character) =>
					character.major && character.firstSeenChapter === work.chapterIds[0],
			)
			// 角色卡注册（upsert 不覆盖已有定稿；firstChapter 标记跟随设定集
			// 每次刷新）——全部主要角色都注册：首章角色 true、其余 false
			// （见 workbenchCharacterCards）。画风卡不在这里注册——它只属于
			// prepareVisual 的非继承分支：继承画风的续卷没有自己的画风卡
			// （系列级事实不是工作台行），而定稿后的首批补画（本函数的另一
			// 调用方）更不该把卡补回来。
			registerCards(
				project,
				workId,
				workbenchCharacterCards(cropBible.characters),
			)
			if (!isCardFinal(project, workId, 'style')) return
			const characterReferences = new Map<string, { cachePath: string }>()
			for (const crop of cropIndex?.characters ?? [])
				if (!characterReferences.has(crop.characterId))
					characterReferences.set(crop.characterId, {
						cachePath: crop.bodyCropPath,
					})
			// 批次覆盖的造型组：准备阶段只画第一章主要角色（烧钱之前先收
			// 创作者意图）；定稿后的首批补画传入显式范围——首章主要角色在
			// 前，其余已注册工作台角色在后（spec 门禁的完整放行面）。
			const groups = (scope ?? firstChapterCharacters).flatMap((character) =>
				(character.costumes ?? []).map(
					(costume) => [character, costume] as const,
				),
			)
			live?.progress.begin('candidates', 0)
			visualStage = 'candidates'
			live?.progress.setTotal('candidates', groups.length)
			for (const [character, costume] of groups) {
				signal.throwIfAborted()
				const key = `${character.id}/${costume.id}`
				if (latestVersion(project, workId, character.id, costume.id)) {
					live?.progress.advance('candidates', {})
					continue
				}
				// 永久性失败标记仍在有效期内：准备腿重跑直接跳过，不再重复烧图片请求。
				if (hasGroupFailure(project, workId, character.id, costume.id)) {
					live?.progress.advance('candidates', { failed: true })
					continue
				}
				const batch = await drawCostumeBatch(
					createArtContext(project, { ...artOptions, signal }),
					cropBible,
					character,
					costume,
					{
						illustration: characterReferences.get(character.id),
					},
				)
				if (batch.candidates.length) {
					addCandidateVersion(project, workId, {
						cardId: character.id,
						costumeId: costume.id,
						entries: batch.candidates.map((candidate) => ({
							cachePath: candidate.cachePath,
							source: candidate.cachePath.includes('costume-epub')
								? ('epub' as const)
								: ('batch' as const),
						})),
					})
					clearGroupFailure(project, workId, character.id, costume.id)
				}
				if (batch.failed) workbenchFailed.set(key, batch.failed)
				// 全成的恢复批次必须清掉上一轮的失败计数——只 set 不 delete
				// 会把陈旧计数永远留在快照里（与样张批次/重画批次同一语义）。
				else workbenchFailed.delete(key)
				// 整批失败/全废的组在数据库里没有任何版本行——快照从不出组，
				// 界面连重试入口都渲染不出来（task06-d）。补进内存投影：
				// 空版本数组 + failed 计数是契约合法形状，重画/重启补齐后
				// 数据库行自然取代它（名称在投影处现查设定集缓存）。
				if (
					!batch.candidates.length &&
					!latestVersion(project, workId, character.id, costume.id)
				) {
					emptyCostumeGroups.add(key)
					if (batch.failed > 0 && batch.permanentFailure)
						markGroupPermanentFailure(project, workId, {
							cardId: character.id,
							costumeId: costume.id,
							reason: batch.permanentFailure.reason,
							message: batch.permanentFailure.message,
							failedCount: batch.failed,
							modelKey: currentImageModel,
						})
				} else emptyCostumeGroups.delete(key)
				live?.progress.advance('candidates', { failed: batch.failed > 0 })
			}
			live?.progress.finish('candidates')
		}

		async function prepareVisual(
			preparation: Preparation,
			signal: AbortSignal,
		) {
			detachPreparationConsumer?.()
			detachPreparationConsumer = preparation.attach(signal)
			if (!started) {
				const prerequisite = await racePreparationAbort(
					preparation.blocker(volumeId),
					signal,
				)
				if (prerequisite) {
					writePreparationState(project, workId, {
						status: 'blocked',
						blocked: {
							kind: 'earlier-volume',
							workId: prerequisite.workId,
							volumeId: prerequisite.volumeId,
							...(prerequisite.label ? { label: prerequisite.label } : {}),
						},
					})
					// The persisted state is honestly 'blocked' — nothing burned,
					// nothing failed. A blocked run never starts a unit, so its
					// underway boundary would hang the explicit continue forever:
					// settle the boundary as reached and let the command resolve —
					// the caller reads the blocker off the returned snapshot.
					resolveLaunchedUnderway?.()
					return
				}
				await racePreparationAbort(preparation.volume(volumeId), signal)
				summary = (await project.read(projectFiles.skeleton(volumeId))).overview
			}
			if (host.stages && !host.stages.includes('art')) {
				livePreparation()?.progress.skip('screening')
				livePreparation()?.progress.skip('candidates')
				// A stopped leg must not commit production state after the
				// creator stopped it: re-check the abort the very moment before
				// the commit — the preparation volume await above resolves through
				// the abort race, but nothing re-checks the signal afterwards.
				signal.throwIfAborted()
				if (!started) {
					queue.start(workId, work.chapterIds)
					if (
						host.stages.some(
							(stage) => stage === 'writing' || stage === 'review',
						)
					)
						queue.confirmVisual(workId)
				}
				return
			}
			const owner = await racePreparationAbort(visualOwner(project), signal)
			const approved = await racePreparationAbort(
				approvedVisual(project),
				signal,
			)
			if (!approved && owner !== workId) {
				const series = await project.read(projectFiles.series)
				const ownerVolumeId = series.volumeIds[0]
				const ownerWork = await project.read(
					projectFiles.work(ownerVolumeId, owner),
				)
				writePreparationState(project, workId, {
					status: 'blocked',
					blocked: {
						kind: 'visual-owner',
						workId: owner,
						volumeId: ownerVolumeId,
						label: ownerWork.title,
					},
				})
			}
			const inherited = await racePreparationAbort(
				admitVisual(host, project, workId),
				signal,
			)
			if (readPreparationState(project, workId)?.status === 'blocked')
				writePreparationState(project, workId, { status: 'running' })
			await refresh()
			await refreshVisualInfo()
			const bible = (await productionBible(project, volumeId, workId)).art
			const screeningConcurrency = await host.config.resolveTextConcurrency()
			// 人物参考的框选 + 裁切（规格「插图人物参考」）是准备阶段的一环：
			// 每个可识别角色写进一张全身、一张脸部参考，多人图由裁切按角色拆开，
			// 整页插图从此不再是人物参考。工作台取代确认点 1 后，筛选结果不再
			// 服务「三选一」确认页，不再整批筛图——裁切照跑（视觉想法里创作者
			// 勾选的插图仍进裁切），黑白标记照旧写入索引供画风参考过滤。
			const live = livePreparation()
			live?.progress.begin('screening', 0)
			visualStage = 'screening'
			const cropIndex = await runCropPass(
				bible,
				signal,
				screeningConcurrency,
				live?.progress,
			)
			const characters = cropIndex?.characters.length
				? await writeCropReferences(cropIndex, bible.characters)
				: bible.characters
			const cropBible = { ...bible, characters }
			live?.progress.finish('screening')
			// 画风来源第 2 档（spec「画风怎么定」）：原作彩色插图在创作者没有
			// 指定画风库画风、也没有全部勾掉时接管画风参考——写进 style.json
			// 的条目带 source: illustration，快照的 visual.style.sourceKind
			// 由此报 'illustration'。黑白插图只作人物参考不进画风（裁切索引
			// 的 colorMode 过滤）；勾掉的插图是创作者的显式拒绝，不进输入。
			// 已有真实画风条目（画风库绑定/原作彩图/创作者样张都在
			// references 里）时跳过——准备重跑不覆盖创作者后来的选择。
			{
				const report = (await project.read(
					projectFiles.importReport,
				)) as WizardReport
				const idea = reportVisualIdea(report)
				const extra = idea.extraStyleText?.trim()
				// 补充画风要求（视觉想法）：追加在本作画风描述之后——用户写的
				// 优先（调研 Settled），库画风/插图/纯文字各档共用这一段。
				const withExtra = (description: string) =>
					extra && !description.includes(extra)
						? `${description}\n\n${extra}`
						: description
				const stored = report.illustrations ?? []
				const selected = new Set(report.selectedIllustrations ?? [])
				const colourModes = new Map(
					(cropIndex?.illustrations ?? []).map(
						(entry) => [entry.id, entry.colorMode] as const,
					),
				)
				const adoptable = colourIllustrations(
					stored
						.filter(({ id }) => selected.has(id))
						.map((illustration) => ({
							id: illustration.id,
							cachePath: illustration.cachePath,
							colorMode: colourModes.get(illustration.id),
						})),
				)
				// 画风来源第 1 档（spec「画风怎么定」+ 视觉想法）：创作者在向导
				// 指定的画风库画风——绑定把描述与当前参考模式下的参考图复制进
				// 工程。库条目被删掉/读不出时按没指定继续往下走（插图、文字），
				// 失败不挡准备——删库不是毁掉在制作品的理由。
				let libraryBound = false
				if (idea.styleId && !inherited) {
					try {
						const bound = await bindLibraryStyle(
							createArtContext(project, artOptions),
							createStyleLibraryStore(join(host.dataDir, 'styles')),
							join(host.dataDir, 'styles'),
							idea.styleId,
						)
						if (extra)
							// 绑定落盘后补写带补充要求的描述——条目所有权与参考图
							// 路径已在 bind 里写对，这里只覆盖 description。scope/fallback
							// 故意传作品级：persistOwnedEntries 把「外层已有同 id 条目
							// 就地更新、否则落 fallback」的规则同一条应用到补写——补写
							// 与 bind 的内部写入必须收进同一个文件，绝不能出现一个条目
							// 两个层级的分叉。第 2/3 档（插图、纯文字）传系列级则是因为
							// 它们只在没有任何真实画风时触发，fallback 落到哪层哪层
							// 就是唯一副本，系列级让续卷直接继承（spec「作品使用画风」）。
							await writeRegistry(createArtContext(project, artOptions), () =>
								persistOwnedEntries(
									project,
									{ level: 'work', volumeId, workId },
									{ level: 'work', volumeId, workId },
									projectFiles.style,
									[{ ...bound, description: withExtra(bound.description) }],
								),
							)
						libraryBound = true
						await refreshVisualInfo()
					} catch (error) {
						signal.throwIfAborted()
						console.error(
							`画风库绑定失败（${idea.styleId}），按未指定继续`,
							error,
						)
					}
				}
				if (
					!libraryBound &&
					adoptable.length &&
					!inherited &&
					bible.style.source?.kind === 'none' &&
					!(bible.style.references ?? []).length
				) {
					await adoptIllustrationStyle(
						project,
						{ level: 'series' },
						{ level: 'series' },
						adoptable,
						withExtra(bible.style.description),
					)
					await refreshVisualInfo()
				}
				// 补充画风要求的末档（视觉想法）：没选画风库、插图也没接管
				// （全黑白/全勾掉/没有插图）时，创作者写下的要求不能丢——落成
				// 纯文字候选条目，覆盖兜底句成为本作的描述；条目仍标
				// 「没有参考图」，工作台照常提示画风会偏 AI 默认并给样张入口。
				// 已有真实条目/继承画风/已写过（重跑零成本）时跳过。
				if (
					extra &&
					!libraryBound &&
					!inherited &&
					bible.style.source?.kind === 'none' &&
					!(bible.style.references ?? []).length &&
					bible.style.description !== extra &&
					!(await approvedVisual(project))
				) {
					await writeRegistry(createArtContext(project, artOptions), () =>
						persistOwnedEntries(
							project,
							{ level: 'series' },
							{ level: 'series' },
							projectFiles.style,
							[
								{
									id: 'style',
									status: 'candidate' as const,
									description: extra,
									source: { kind: 'none' as const },
									noReferenceImage: true,
								},
							],
						),
					)
					await refreshVisualInfo()
				}
			}
			// 注册工作台卡（upsert 不覆盖已有定稿）；继承系列画风的作品画风卡
			// 直接定稿（contract.md Revision (s2) §5）。全部主要角色都注册——
			// 首章角色 firstChapter true、其余 false（见 workbenchCharacterCards）。
			if (inherited) {
				// 继承画风的续卷不注册自己的画风卡行：画风是系列级事实，
				// 工作台界面不为同一条目开一张空洞回声卡（f1 迁移钉下的形状：
				// 快照 visual.cards 为空而 gates 成立——闸门经 styleFinal 的
				// 系列级 fallthrough 直接成立，重启重跑也不丢）。这里只跑
				// 副作用：确认条目落盘（幂等）+ 闸门成立时的开工提交。
				await confirmSeriesStyleReferences()
				await afterCardFinalized('style')
			}
			registerCards(project, workId, [
				...(inherited ? [] : [{ cardId: 'style', kind: 'style' as const }]),
				...workbenchCharacterCards(cropBible.characters),
			])
			signal.throwIfAborted() // autoFinalize（取代「已有参考图时停在确认点 1」，迁移语义反向）：
			// 开时准备阶段自动定稿画风卡——造型候选的门禁由此放行；
			// 关时卡停草稿，等创作者在工作台定稿（候选由重画命令触发，
			// 准备阶段不为未定稿的画风烧钱）。
			const settingsNow = (
				await project.read(projectFiles.work(volumeId, workId))
			).settings as { autoFinalize?: boolean }
			if (settingsNow.autoFinalize === true && !inherited) {
				signal.throwIfAborted()
				await finalizeCardWithEffects('style')
			}
			// 画风末档（spec「画风怎么定」：「在工作台里用书中主要角色画几张
			// 画风样张，选中的一张作为本作的画风参考」）：纯文字兜底且还没有
			// 任何样张版本时，准备阶段异步起一批样张进 (style, sample) 组——
			// 创作者进工作台就有样张可挑、可带修改意见重画；定稿画风卡时生效
			// 样张经 chooseStyleSample 写成本作画风参考。样张不堵准备完成：
			// 批次在后台画，失败按组透出快照。已有真实参考/继承画风/已有版本
			// 时跳过（重跑零成本）。
			if (
				!inherited &&
				!latestVersion(project, workId, 'style', 'sample') &&
				!hasGroupFailure(project, workId, 'style', 'sample')
			) {
				const current = (await productionBible(project, volumeId, workId)).art
				if (!current.style.references?.length) {
					const count = current.characters.filter(
						(character) =>
							character.major &&
							character.firstSeenChapter === work.chapterIds[0],
					).length
					if (count) launchStyleSampleBatch({ count: Math.min(count, 4) })
				}
			}

			await runCostumeBatches(cropBible, cropIndex, signal)
			if (settingsNow.autoFinalize === true) {
				// 自动定稿：每张已具备候选的角色卡执行与 finalizeCard 命令相同的
				// 逻辑（定稿 + 安装 + 放行）；使 firstChapterReady 成立的那次定稿
				// 在 afterCardFinalized 里提交章节行并恢复——第一章自动开工。
				for (const card of readWorkbenchState(project, workId).cards) {
					if (card.kind !== 'character' || card.status === 'final') continue
					signal.throwIfAborted()
					await finalizeCardWithEffects(card.cardId)
				}
			}
			await refresh()
			// Abort re-check before the commit: candidate assembly and the
			// settings refresh above are abort-oblivious file/cache work, and
			// a stopped leg must not stage production rows after the creator
			// stopped it. 章节行只在放行条件成立时提交（afterCardFinalized 内
			// 同一份判定）：创作者还没定稿时准备在这里结束，作品在工作台里
			// 等定稿，不再停在整体确认点。
			signal.throwIfAborted()
			if (!started && firstChapterReady(project, workId)) {
				queue.start(workId, work.chapterIds)
				queue.confirmVisual(workId)
			}
		}

		function prepareInBackground(
			run: (signal: AbortSignal) => Promise<void>,
			resumeQueue = false,
		) {
			if (preparing) return undefined
			const controller = new AbortController()
			if (host.shutdown.signal.aborted) controller.abort()
			else
				host.shutdown.signal.addEventListener(
					'abort',
					() => controller.abort(),
					{
						once: true,
					},
				)
			preparationController = controller
			// The launch latch keys on the work, never the session (DEFECT-1):
			// a pre-warm session and the explicit continue of the same work run
			// in different session instances, and their prepareVisual legs must
			// serialize — otherwise both legs observe "nothing in flight",
			// launch, and race their commits against the same chapter rows.
			// The latch is held for the whole preparation leg; a second launcher
			// arriving mid-flight waits the first leg out inside its own leg
			// and then re-decides on the settled state: preparation finished
			// (or failed honestly), so there is nothing to duplicate. The wait
			// happens inside the leg, not before it: the controller and the
			// persisted running row exist from the synchronous decision point
			// on, so production.stop can never miss a launching leg.
			const launchKey = `${project.root}:${workId}`
			// Captured synchronously at the launch decision, before this launch
			// registers its own latch: the prior leg this one must serialize
			// behind. The launch decisions of two overlapping runs are themselves
			// serialized by the caller chain (a second explicit continue awaits
			// the first launch's synchronous registration before its own
			// decision fires), so the capture here names the predecessor, never
			// this leg — registration below can only overwrite the entry after
			// the capture already happened. The job body re-checks by identity
			// as a backstop: a leg must never wait on itself.
			const inFlight = host.preparationLaunches.get(launchKey)
			writePreparationState(project, workId, { status: 'running' })
			const job = host
				.runJob(async () => {
					// The latch wait races this leg's own abort: a stop must never
					// block on a sibling session's preparation leg finishing — the
					// stopped leg dies here and the sibling's run converges on its
					// own. The identity re-check covers the one scheduling the
					// synchronous capture cannot: two launches decided inside one
					// microtask window, where the second capture already reads the
					// overwritten entry — itself.
					const predecessor =
						inFlight !== undefined && inFlight !== launchLatch
							? inFlight
							: undefined
					if (predecessor)
						await racePreparationAbort(predecessor, controller.signal)
					controller.signal.throwIfAborted()
					// The predecessor's outcome is history: re-stake the running
					// claim so a failed predecessor's row never survives this
					// leg's success, and so the stop command keeps seeing a live
					// running preparation for exactly the leg that owns it.
					if (predecessor)
						writePreparationState(project, workId, { status: 'running' })
					// The leg waited out may have finished the work's preparation
					// entirely. This leg still runs its own prepareVisual: every
					// model unit resolves journaled (zero cost) and queue.start is
					// idempotent, so the re-run converges — and the session-local
					// workbench state assembles on this session too: the snapshot
					// failed counts live in this session's workbenchFailed map and
					// its progress consumer attaches here, neither of which a
					// skip-the-rerun shortcut could ever populate.
					await run(controller.signal)
					// 崩溃恢复的重跑（task 06 时序：候选补画与第一章制作在崩溃
					// 窗口里重叠）不带开工副作用——章节行早已提交，准备收敛时
					// 没有事件会再踢派发：作品停在 paused/crashed、第一章任务
					// 停在 interrupted，而 continue 本身走准备分支从不执行
					// queue.continue。重跑收敛在这里把中断的章节队列恢复进槽位
					// ——requeueWork 把作品重新排队、泵在同一进程内重新派发；
					// continueWork 对 active/queued 之外的状态幂等，章节行还
					// 没提交的作品（首轮准备）不走这个分支，语义不变。
					if (
						resumeQueue &&
						!controller.signal.aborted &&
						!host.shutdown.signal.aborted
					)
						queue.continue(workId)
				})
				.then(
					() => {
						// The latch identity is the outcome ownership token: a
						// successor that serialized behind this leg already holds
						// the map entry, so a displaced leg writes nothing. While
						// the token is still this leg's own, its success IS the
						// truth of the run and overwrites whatever a dead
						// predecessor left behind — a failed predecessor's row
						// must never outlive the rerun that actually finished
						// the work. What success never overwrites is this leg's
						// own honest terminal state: a run that parked blocked
						// behind an earlier volume ends successfully without
						// preparing anything, and a stopped row is the creator's
						// word — neither is the predecessor's history.
						if (host.preparationLaunches.get(launchKey) === launchLatch) {
							const terminal = readPreparationState(project, workId)?.status
							if (terminal !== 'blocked' && terminal !== 'stopped')
								writePreparationState(project, workId, { status: 'done' })
						}
						host.notify?.bibleChanged(workId, undefined, 'preparation')
					},
					(error: unknown) => {
						// Shutdown aborts preparation controllers as part of service
						// teardown, not because preparation itself failed. Leaving the
						// persisted row as running lets startup recovery present the
						// truthful stopped/crashed state instead of a misleading failure.
						if (host.shutdown.signal.aborted) return
						// A creator stop already persisted the honest stopped row —
						// the abort unwind must not overwrite it with a failure.
						if (readPreparationState(project, workId)?.status === 'stopped')
							return
						// Cancellation is an interruption, never a failure: the
						// latch evicting this leg hands outcome ownership to the
						// successor that already re-staked running, and an abort
						// nobody owns leaves the row running for startup recovery
						// to report honestly as stopped/crashed. Persisting failed
						// here would let a dead leg overwrite its successor's truth.
						if (
							typeof error === 'object' &&
							error !== null &&
							(error as { code?: unknown }).code === 'cancelled'
						)
							return
						// A latched successor owns the outcome now: the map no
						// longer holds this leg's latch, so this leg's failure is
						// private history — writing it would overwrite the
						// successor's running row with a corpse's report.
						if (host.preparationLaunches.get(launchKey) !== launchLatch) return
						const failure = creatorCommandError(error)
						const failedStage = preparationFailureStage()
						livePreparation()?.progress.failStage(failedStage)
						writePreparationState(project, workId, {
							status: 'failed',
							failedStage,
							error: failure,
						})
					},
				)
			// The leg never rejects into a waiter: every failure path is
			// handled in the then above and surfaces through the persisted
			// preparation state. Waiters (the latch, production.stop) only
			// ever serialize on it.
			const launchLatch = job
				.finally(() => {
					detachPreparationConsumer?.()
					detachPreparationConsumer = undefined
					preparing = undefined
					if (host.preparationLaunches.get(launchKey) === launchLatch)
						host.preparationLaunches.delete(launchKey)
					emit()
				})
				.then(
					() => undefined,
					() => undefined,
				)
			host.preparationLaunches.set(launchKey, launchLatch)
			preparing = launchLatch
			return preparing
		}
		function launchPreparation(resuming = false, resumeQueue = false) {
			// Capture the exact run's underway boundary into the session-visible
			// deferred before the job even starts: continueProduction awaits it
			// immediately after launching, when `prepare()` has not yet resolved
			// the preparation — a livePreparation() read at that point would
			// race the asynchronous settings load and come back empty, letting
			// a start failure escape the command. The deferred is session-local
			// state, so a stop evicting the run never poisons the next launch.
			// The boundary races the run's own underway against an explicit
			// rejection: a blocked run never starts a unit, so its underway
			// would hang forever — the prepareVisual blocked branch rejects the
			// boundary with the prerequisite instead. Chaining the capture onto
			// the run promise would make that later rejection a no-op, hence
			// the race rather than a flat resolve.
			const boundary = Promise.withResolvers<void>()
			launchedUnderway = boundary.promise
			resolveLaunchedUnderway = () => boundary.resolve()
			// Consumers that never await the boundary (the gate-rebuild relaunch)
			// must not leave its rejection unhandled; the original failure already
			// surfaces through the persisted preparation state and `preparing`.
			boundary.promise.catch(() => {})
			return prepareInBackground(async (signal) => {
				// A run that dies before even resolving its preparation — settings
				// unreadable, the project corrupted — must not leave the start
				// command hanging on a boundary nobody settles; once the
				// preparation exists its own underway promise is the boundary.
				let preparation: Preparation
				try {
					preparation = await racePreparationAbort(prepare(resuming), signal)
					preparation.underway.then(
						() => boundary.resolve(),
						(error) => boundary.reject(error),
					)
				} catch (error) {
					boundary.reject(error)
					throw error
				}
				await prepareVisual(preparation, signal)
			}, resumeQueue)
		}
		host.checkOpen()
		await refreshVisualInfo()
		// 重启后的主视觉恢复：绘制在会话内只记路径，重启后按同一份判定
		// 重解一次——文件还在（落盘即永久）就把 mainVisual 还给快照；
		// 画风卡没定稿的作品没有主视觉，探测不到就不报（与此前一致）。
		// 判定失败（bible 还没合成出来等准备期状态）不影响会话开启。
		const styleFinalNow = styleFinal(project, workId)
		const styleDraftNow =
			!styleFinalNow &&
			project.database
				.prepare(
					"SELECT 1 FROM visual_card WHERE work_id = ? AND card_id = 'style' AND status = 'draft'",
				)
				.get(workId) !== undefined
		if (styleFinalNow || styleDraftNow) {
			try {
				const bible = (await productionBible(project, volumeId, workId)).art
				const resolved = await mainVisualPath(
					createArtContext(project, artOptions),
					bible,
				)
				const absolute = join(project.root, resolved)
				if (existsSync(absolute)) {
					mainVisualFile = {
						path: resolved,
						drawnAt: Math.max(0, Math.floor(statSync(absolute).mtimeMs)),
					}
					if (styleDraftNow) styleRedrawPending = true
				}
			} catch {
				// 开启会话不为主视觉探测失败：下一次定稿/重画会重新解析。
			}
		}
		// 重开恢复前先按当前图片模型核对持久化的「已放弃自动重试」标记：
		// 换了模型就清掉旧标记（让恢复探针重新尝试）；同一模型则重建
		// workbenchFailed 与 emptyCostumeGroups，重开后快照照旧显示失败与重试入口。
		clearStaleGroupFailures(project, workId, currentImageModel)
		for (const failure of readGroupFailures(project, workId)) {
			const key = `${failure.cardId}/${failure.costumeId}`
			workbenchFailed.set(key, failure.failedCount)
			if (!latestVersion(project, workId, failure.cardId, failure.costumeId))
				emptyCostumeGroups.add(key)
		}
		// 崩溃恢复（task06-d）：画风已定稿而候选批次死在崩溃/关机窗口时，
		// 唯一的补画触发（定稿 IPC 副作用）永远不会再来——准备已 done 的
		// 作品不会重跑准备腿，工作台只剩空组且无路可恢复。会话开启即恢复
		// 批次：state 派生（风格定稿 && 注册角色缺候选版本），批次内部只画
		// 缺失的组、经文件存在性检查复用已落盘候选。与准备重跑的并发按
		// 状态收敛不叠画：准备腿自己的 candidates 步对已有版本的组逐组
		// 跳过，本批次的组判定同一存在性语义——两边都跑时各自只补
		// 自己看到的缺口；同组重叠补画落同一批确定性路径的文件
		// （写相同字节），版本行各记一条新版本是诚实的绘制史，不是
		// 重复扣费之外的语义错误。非视觉作品（derivedFrom 等没有工作台
		// 卡行的）不参与：没有任何注册角色卡时无组可缺。
		if (styleFinal(project, workId) && !host.shutdown.signal.aborted) {
			// 缺口判定与批次共用同一个 missingCostumeUnits（逐造型的缺失
			// 测试）：一套造型落了另一套没落的崩溃半截面也是缺口——只看
			// 「卡有没有任何组」的整卡判定会漏掉它。state 读取是纯同步
			// SQLite 不抛；探针的意外不挡会话开启（与主视觉探测同一态度），
			// 批次启动即抛也由火忘句柄的 catch 兜底记录。
			try {
				const missing = await missingCostumeUnits(
					readWorkbenchState(project, workId).cards,
				)
				if (missing.length) launchFirstCostumeBatch()
			} catch (error) {
				// 开启会话不为恢复探针失败：意外时留待下一次定稿/重启重探。
				console.error(`造型候选恢复探针失败（${workId}）`, error)
			}
		}
		admitted = true
		emit()

		host.chapterRecords.set(workId, records)
		host.settingsRefreshers.add(() => refresh(true))
		function continueProduction() {
			continuing ??= host
				.runJob(async () => {
					const controller = new AbortController()
					if (host.shutdown.signal.aborted) controller.abort()
					else
						host.shutdown.signal.addEventListener(
							'abort',
							() => controller.abort(),
							{ once: true },
						)
					if (preparing) return snapshot()
					const persisted = readPreparationState(project, workId)
					const chaptersExist = !!data
						.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
						.get(workId)
					const preparationIncomplete =
						persisted !== undefined && persisted.status !== 'done'
					// 重启廉价探针（先于整腿重跑）：准备已经做完、闸门其实成立、
					// 只是章节行还没提交（定稿后重启/崩溃的窗口）时，开工只在
					// 这一刻提交——重跑整条准备会把分钟级的合成/出图白白再烧
					// 一遍。queue.start 幂等（章节行存在性检查），confirmVisual
					// 恢复后派发循环按 visual_card 现读逐图门禁。
					if (
						!chaptersExist &&
						persisted?.status === 'done' &&
						firstChapterReady(project, workId)
					) {
						queue.start(workId, work.chapterIds)
						queue.confirmVisual(workId)
					}
					const chaptersNow =
						chaptersExist ||
						!!data
							.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
							.get(workId)
					const needsPreparation =
						!work.derivedFrom &&
						(!chaptersNow ||
							preparationIncomplete ||
							(!persisted && queue.snapshot(workId).phase === 'confirm-visual'))
					if (needsPreparation) {
						launchPreparation(
							pausedAfterCrash || persisted?.stopReason === 'crashed',
							chaptersNow,
						)
						// The explicit-start boundary (D2/IPC-17): the command answers
						// once the preparation is genuinely underway — its first model
						// unit dispatched. A preparation that cannot start even one
						// unit (invalid model configuration, a missing prerequisite)
						// rejects here so the caller's alert carries the real error
						// instead of a success snapshot over a row flipping to
						// 准备失败. Everything underway reports later failures through
						// the persisted preparation state on the snapshot.
						const underway = launchedUnderway
						if (underway) {
							try {
								await racePreparationAbort(underway, controller.signal)
							} catch (error) {
								if (controller.signal.aborted) return snapshot()
								// Only a configuration error rejects the command: nothing
								// can run until the creator fixes the model setup, so the
								// alert must surface right at the continue/start control
								// rather than as a snapshot row the queue drawer cannot
								// show. Every other startup failure (corruption, transient
								// model errors) resolves here and surfaces honestly
								// through the persisted preparation state instead.
								const code =
									error instanceof Error && 'code' in error
										? error.code
										: (error as { code?: string } | undefined)?.code
								if (code !== 'invalid_config') return snapshot()
								throw error
							}
						}
						return snapshot()
					}
					await refresh()
					queue.continue(workId)
					return snapshot()
				})
				.finally(() => {
					continuing = undefined
				})
			return continuing
		}

		/**
		 * 参考图输出的显示投影（契约与候选快照/e2e 修复轮 §6 同一语义）：
		 * references 的 path 在工程内是持久真相，但 novelive://cache 只
		 * 服务 userData 缓存目录——出网前逐张复制成内容寻址的缓存副本
		 * 路径，界面 resourceUrl() 直用。文件缺失（作品包不含原图等）
		 * 保留原路径透出，复制失败照常传播。
		 */
		async function projectReferencePaths(
			references: readonly { path: string; description: string }[],
		) {
			return Promise.all(
				references.map(async (reference) => {
					// 结构化槽位是 wire 投影层的派生（description 前缀与服务端
					// slotOf 同一规则）——UI 槽位判定不匹配中文前缀；不落库。
					const slot = slotOf(reference.description)
					const withSlot = slot ? { ...reference, slot } : reference
					try {
						return {
							...withSlot,
							path: await cache(host, project, reference.path),
						}
					} catch (error) {
						if (isFsError(error, 'ENOENT')) return withSlot
						throw error
					}
				}),
			)
		}

		return {
			workId,
			project,
			queue,
			snapshot,
			records,
			finalizeCard: (input: CommandInput<'production.finalizeCard'>) =>
				host.runJob(async () => {
					await refresh()
					await finalizeCardWithEffects(input.cardId)
					return snapshot()
				}),
			reopenCard: (input: CommandInput<'production.reopenCard'>) =>
				host.runJob(async () => {
					reopenCard(project, workId, input.cardId)
					if (input.cardId === 'style') styleRedrawPending = true
					queue.wake()
					emit()
					return snapshot()
				}),
			redrawCandidates: (input: CommandInput<'production.redrawCandidates'>) =>
				host.runJob(async () => {
					const key = `${input.cardId}/${input.costumeId}`
					if (regenerating)
						return fail('invalid_config', '候选正在重画，请等这次完成')
					const base = prepareRedraw(project, workId, input)
					await refresh()
					const version =
						latestVersion(project, workId, input.cardId, input.costumeId) + 1
					// 重画是异步出图（契约 §3）：控制器挂在这次命令上，
					// production.stop 中止它；关机信号并联。命令先返回快照——
					// 快照里该组带 drawing 标记，绘制完成后 emit 再推。
					const controller = new AbortController()
					const signal = AbortSignal.any([
						controller.signal,
						host.shutdown.signal,
					])
					// 上一次的失败在新一批启动时清掉——失败透出的是「最近一次」，
					// 新批次就是创作者对失败的回应。
					if (lastRedrawError?.key === key) lastRedrawError = undefined
					const isStyleSample = input.cardId === 'style'
					// job 同步占位：catch 最早在首个 await 落定后才执行，那时赋值
					// 早已完成——闭包捕获的是变量本身（与首批补画同一模式）。
					let job!: {
						key: string
						controller: AbortController
						done: Promise<void>
						error?: { code: string; message: string }
					}
					const run = (async () => {
						try {
							const bible = (await productionBible(project, volumeId, workId))
								.art
							const batch = isStyleSample
								? // 画风样张组（契约 §3：cardId 'style' + costumeId 'sample'）：
									// 没有 bible 角色可查——样张组走自己的角色轮换出图通道，
									// 修改意见与基底样张同规则进内容段/identity 参考。
									await drawStyleSampleBatch(
										createArtContext(project, { ...artOptions, signal }),
										bible,
										{
											version,
											count: input.count,
											firstVolumeChapters: work.chapterIds,
											note: base.note,
											baseCachePath: base.cachePath,
										},
									)
								: await (async () => {
										const character = bible.characters.find(
											({ id }) => id === input.cardId,
										)
										const costume = character?.costumes?.find(
											({ id }) => id === input.costumeId,
										)
										if (!character || !costume)
											throw new Error('这套造型不在设定集里，请刷新后重试')
										return redrawCostumeBatch(
											createArtContext(project, { ...artOptions, signal }),
											bible,
											character,
											costume,
											{
												baseCachePath: base.cachePath,
												note: base.note,
												count: input.count,
												version,
											},
										)
									})()
							if (batch.candidates.length) {
								addCandidateVersion(project, workId, {
									cardId: input.cardId,
									costumeId: input.costumeId,
									entries: batch.candidates.map((candidate) => ({
										cachePath: candidate.cachePath,
										source: 'redraw' as const,
									})),
									note: base.note,
									// 空组重试没有真实基底——版本历史不虚指 base
									// （prepareRedraw 无 cachePath 即首批语义）。
									...(base.cachePath
										? {
												base: {
													version: input.baseVersion,
													candidateIndex: input.baseCandidateIndex,
												},
											}
										: {}),
								})
								clearGroupFailure(
									project,
									workId,
									input.cardId,
									input.costumeId,
								)
								emptyCostumeGroups.delete(key)
							} else if (batch.failed > 0 && batch.permanentFailure) {
								if (
									!latestVersion(project, workId, input.cardId, input.costumeId)
								)
									emptyCostumeGroups.add(key)
								markGroupPermanentFailure(project, workId, {
									cardId: input.cardId,
									costumeId: input.costumeId,
									reason: batch.permanentFailure.reason,
									message: batch.permanentFailure.message,
									failedCount: batch.failed,
									modelKey: currentImageModel,
								})
							} else if (
								!latestVersion(project, workId, input.cardId, input.costumeId)
							) {
								emptyCostumeGroups.add(key)
							}
							if (batch.failed) workbenchFailed.set(key, batch.failed)
							else workbenchFailed.delete(key)
						} catch (error) {
							// 失败必须到达创作者：命令早已返回成功快照，错误记在批次
							// 句柄上并透出到该组快照（error 字段），批次清空后由
							// lastRedrawError 继续透出，直到同组下一次重画启动。
							// 中止（停止/关机）不算失败。
							console.error(`候选重画失败（${key}）`, error)
							if (!signal.aborted) {
								const info = visualErrorInfo(error)
								job.error = info
								lastRedrawError = { key, error: info }
							}
						} finally {
							regenerating = undefined
							if (!host.shutdown.signal.aborted) emit()
						}
					})()
					job = {
						key,
						controller,
						done: run.then(
							() => undefined,
							() => undefined,
						),
					}
					regenerating = job
					emit()
					return snapshot()
				}),
			restoreVersion: (input: CommandInput<'production.restoreVersion'>) =>
				host.runJob(async () => {
					await refresh()
					if (input.cardId === 'style') {
						// 画风样张组的「恢复/挑选」只动生效指针：样张不是人物立绘，
						// 不安装进 asset-registry（`style/sample/neutral` 是无人消费
						// 的垃圾条目）——它的生效路径是定稿时的 chooseStyleSample。
						resolveVersionCandidate(project, workId, {
							cardId: input.cardId,
							costumeId: input.costumeId,
							version: input.version,
							candidateIndex: input.candidateIndex,
						})
						markCurrentVersion(project, workId, {
							cardId: input.cardId,
							costumeId: input.costumeId,
							version: input.version,
							candidateIndex: input.candidateIndex,
						})
					} else {
						await installCostumeCandidate(input.cardId, input.costumeId, {
							version: input.version,
							candidateIndex: input.candidateIndex,
						})
					}
					emit()
					return snapshot()
				}),
			drawStyleSamples: (input: CommandInput<'production.drawStyleSamples'>) =>
				host.runJob(async () => {
					await refresh()
					// 门禁（契约）：末档不成立（已有真实参考图）或画风已定稿时
					// 拒绝——定稿后的画风迭代走「改回草稿」。批次在飞时幂等：
					// 重复点击返回当前快照（组上已带 drawing 标记）。
					if (isCardFinal(project, workId, 'style'))
						return fail('invalid_config', '画风已定稿，先改回草稿再画样张')
					const bible = (await productionBible(project, volumeId, workId)).art
					if (bible.style.references?.length)
						return fail('invalid_config', '本作已有画风参考图，不需要画风样张')
					if (!sampleBatch) {
						const count =
							input.count ??
							bible.characters.filter(
								(character) =>
									character.major &&
									character.firstSeenChapter === work.chapterIds[0],
							).length
						if (!count)
							return fail(
								'invalid_config',
								'设定集里还没有第一章的主要角色，画不了样张',
							)
						launchStyleSampleBatch({ count: Math.min(count, 4) })
					}
					emit()
					return snapshot()
				}),
			listCharacterCrops: (
				input: CommandInput<'production.listCharacterCrops'>,
			) =>
				host.runJob(async () => {
					const bible = (await productionBible(project, volumeId, workId)).art
					const crops = await listCharacterCrops(
						project,
						bible.characters,
						input.characterId,
					)
					// 与候选快照同一投影（e2e 修复轮修订 §6）：工程内路径服务不到
					// novelive://cache，逐张复制成内容寻址的缓存副本路径。
					return {
						crops: await Promise.all(
							crops.map(async (crop) => ({
								...crop,
								cachePath: await cache(host, project, crop.cachePath),
							})),
						),
					}
				}),
			setCharacterReference: (
				input: CommandInput<'production.setCharacterReference'>,
			) =>
				host.runJob(async () => {
					const references = await setCharacterReference(
						project,
						workId,
						input.characterId,
						input.slot,
						input.cropId,
					)
					host.notify?.bibleChanged(workId, volumeId, 'patch')
					emit()
					return { references: await projectReferencePaths(references) }
				}),
			removeCharacterReference: (
				input: CommandInput<'production.removeCharacterReference'>,
			) =>
				host.runJob(async () => {
					const references = await removeCharacterReference(
						project,
						workId,
						input.characterId,
						input.slot,
					)
					host.notify?.bibleChanged(workId, volumeId, 'patch')
					emit()
					return { references: await projectReferencePaths(references) }
				}),
			uploadCharacterReference: (
				input: CommandInput<'production.uploadCharacterReference'>,
			) =>
				host.runJob(async () => {
					const references = await uploadCharacterReference(
						project,
						workId,
						input.characterId,
						input.slot,
						input.path,
					)
					host.notify?.bibleChanged(workId, volumeId, 'patch')
					emit()
					return { references: await projectReferencePaths(references) }
				}),

			start: () => continueProduction(),
			continue: () => continueProduction(),
			stop: (input?: CommandInput<'production.stop'>) =>
				host.runJob(async () => {
					// 逐组停止（视觉工作台造型区「停止」）：cardId+costumeId 成对
					// 提供时只中止这一组的重画批次——不动准备、队列与其他出图
					// 任务（创作者停的是这次重画，不是整部作品的生产）。
					if (input && 'cardId' in input && 'costumeId' in input) {
						await abortWorkbenchJobs(`${input.cardId}/${input.costumeId}`)
						emit()
						return {
							workId,
							mode: 'immediate' as const,
							cancelledQueued: 0,
							abortedRunning: 0,
							preparationStopped: false,
						}
					}
					const persisted = readPreparationState(project, workId)
					// True only when a live run is actually interrupted: a preparation
					// already parked in blocked exited on its own (nothing is burning,
					// nothing is aborted), so claiming it stopped would lie in the toast.
					const preparationStopped =
						preparing !== undefined || persisted?.status === 'running'
					if (preparationStopped) {
						writePreparationState(project, workId, {
							status: 'stopped',
							stopReason: 'user',
						})
						preparationController?.abort()
						// Await the unwinding before returning: the abort settles the
						// in-flight model calls asynchronously, and a continue that
						// arrives while `preparing` is still set would no-op against
						// the dying run — the creator's 继续 must always restart. The
						// rejection is already accounted for in prepareInBackground's
						// own then-handler, so settling here only observes it.
						if (preparing) await preparing.catch(() => {})
					}
					const result = queue.stop(workId)
					// An in-flight candidate regeneration burns image calls on its
					// own per-command controller: stopping the work aborts it too —
					// honest stop means nothing keeps drawing after the answer.
					await abortWorkbenchJobs()
					if (preparationStopped) emit()
					return { ...result, preparationStopped }
				}),
			settleWorkbenchJobs: () => abortWorkbenchJobs(),
			retry: (chapterId: string) =>
				host.runJob(async () => {
					await refresh()
					queue.retryChapter(workId, chapterId)
					return snapshot()
				}),
			redo: (chapterId: string, commitApproval?: CommitApproval) =>
				host.runJob(async () => {
					await refresh()
					queue.redoChapter(workId, chapterId, commitApproval)
					return snapshot()
				}),
			pickAssetCandidate: (assetId: string, candidateId: string) =>
				host.runJob(async () => {
					await refresh()
					await queue.pickAssetCandidate(workId, assetId, candidateId)
					return snapshot()
				}),
			rewriteScene,
			redraw,
			adoptImage,
			imageConcurrency,
			async asset(id: string) {
				const asset = (await service.registry()).entries.find(
					(entry) =>
						entry.id === id &&
						(entry.status === 'drawn' || entry.status === 'placeholder'),
				)
				return asset
					? { cachePath: await cache(host, project, asset.path) }
					: null
			},
		}
	} catch (error) {
		// Cleanup path: the session-open failure itself propagates via the
		// rethrow below; this only tears down the half-assembled session so a
		// retry does not inherit a live scheduler or a closed project.
		if (scheduler) {
			scheduler.dispose()
			await scheduler.idle()
			host.schedulers.delete(scheduler)
		}
		host.workQueue.detach(workId)
		project.close()
		host.checkOpen()
		throw error
	}
}

export async function get(host: ProductionHost, workId: string) {
	await host.ready()
	host.checkOpen()
	const session = host.sessions.get(workId)
	if (session) return session
	// 打开会话本身不计入制作忙碌：打开只读工程状态、恢复中断的现场，
	// 真正的制作活动（整卷准备、章节调度）分别由 preparation 的 loading
	// 计数和 workQueue.busy 覆盖——若把只读打开也算忙碌，打开作品页/
	// 编辑器后立刻退出会弹出假的「制作仍在进行」确认（且 awaitingVisual
	// 的豁免本就只是抵消这里的计数，两边同减后语义不变）。
	const result = open(host, workId).catch((error) => {
		// Cleanup path: the open failure itself propagates via the rethrow
		// below; this only evicts the rejected session so a retry re-opens.
		host.sessions.delete(workId)
		throw error
	})
	host.sessions.set(workId, result)
	return result
}
