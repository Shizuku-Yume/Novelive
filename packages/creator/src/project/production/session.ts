import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import type { CommitApproval } from '../../chat/tools'
import {
	type CommandInput,
	creatorCommandError,
	type EventEnvelope,
	type ProductionSnapshot,
} from '../../contract'
import { withResourceLock } from '../../editor/history/storage'
import { isFsError } from '../../fs-error'
import {
	readImportWizard,
	screenImportedIllustrations,
} from '../../import/wizard'
import {
	ChapterScheduler,
	type ProductionWorker,
} from '../../scheduler/chapter'
import { readQueueWork } from '../../scheduler/work-queue'
import { existing } from '../../synthesis/patch'
import { withUsage } from '../../usage'
import { chapterImageBudget } from '../../usage/spend'
import { Project } from '../index'
import {
	chapterWorker,
	productionBible,
	productionModels,
} from '../production-worker.js'
import { cache, directory, identity } from './bindings'
import { crashPaused, fail } from './fail'
import { startPreparation } from './preparation'
import { recoverProject } from './recovery'
import type { ProductionHost, ProductionSession } from './types'
import { admitVisual, approvedVisual, visualOwner } from './visual'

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
		)
		const service = art(host.shutdown.signal)
		const data = project.database
		data
			.prepare(
				'INSERT OR IGNORE INTO work (work_id, title, queue_pos, created_at) VALUES (?, ?, 0, ?)',
			)
			.run(workId, work.title, Date.now())
		const started = data
			.prepare('SELECT 1 FROM chapter WHERE work_id = ? LIMIT 1')
			.get(workId)
		async function prepare(resuming = false) {
			const currentModels = await settings()
			let preparation = host.preparations.get(project.root)
			while (preparation && !(await preparation.has(volumeId))) {
				await preparation.running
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
				)
				host.preparations.set(project.root, preparation)
			}
			return preparation
		}
		const pausedAfterCrash = crashPaused(project, workId)
		const preparation =
			pausedAfterCrash || work.derivedFrom ? undefined : await prepare()
		let continuing: Promise<ProductionSnapshot> | undefined
		let pool: Awaited<ReturnType<typeof service.candidates>> | undefined
		let visual: ProductionSnapshot['visual'] = null
		let confirmingVisual = false
		let admitted = false
		// Volume preparation (chapter previews, synthesis, visual candidates)
		// takes minutes with real models. The session is admitted before it and
		// reports it through the snapshot instead of holding production.get.
		let preparationState: ProductionSnapshot['preparation']
		let preparing: Promise<void> | undefined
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
		): 'write' | 'review' | 'stage' | undefined {
			return purpose === 'write' || purpose === 'review' || purpose === 'stage'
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
		function snapshot(): ProductionSnapshot {
			const result = queue.snapshot(workId)
			return {
				...result,
				exportTarget: { projectRoot: project.root, volumeId },
				title: work.title,
				summary,
				chapterTitles,
				visual: result.phase === 'confirm-visual' ? visual : null,
				...(preparationState ? { preparation: preparationState } : {}),
				...attentionFields(),
			}
		}
		// Review-exhausted base assets surface with their persisted candidates
		// (spec §4.6). The candidate files live in the project; display copies
		// are content-addressed into the cache directory, written once each.
		const attentionCopyMemo = new Map<string, string>()
		// Registry types are stable for this purpose: an entry never changes
		// type once registered.
		const registryPath = 'assets/asset-registry.json'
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
			const registry = JSON.parse(raw) as {
				entries: { id: string; type: string }[]
			}
			return registry.entries.find(({ id }) => id === assetKey)?.type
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
			for (const run of queue.runLog(workId)) {
				if (run.kind !== 'chapter') continue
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
						chapterId: run.ref,
						step: purpose,
						status,
						...(step.errorKind ? { errorKind: step.errorKind } : {}),
						...(step.errorMessage ? { detail: step.errorMessage } : {}),
					})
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
			onChange: emit,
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
					? readQueueWork(data, {
							link,
							title: work.title,
							projectDir: project.root,
						})
					: null,
			busy: () => queue.busy,
			wake: () => queue.wake(),
		})
		async function refresh() {
			const next = await settings()
			host.checkOpen()
			setModels(next)
			// 同步换上新读出的 work：作品设置（输出分辨率等）对还没开始的
			// 任务生效，进行中的任务不受影响（PRD-7）。与 settings() 一样
			// 在 settings: 资源锁下读，与写回同一粒度。
			setWork(
				await withResourceLock(project, `settings:${workId}`, () =>
					project.read(projectFiles.work(volumeId, workId)),
				),
			)
			queue.setImageConcurrency(next.image.concurrency)
		}
		async function confirmSeriesVisual(
			...args: Parameters<typeof service.confirmVisual>
		) {
			const chosen = await art(host.shutdown.signal).confirmVisual(...args)
			if (!(await approvedVisual(project))) {
				const file = projectFiles.style({ level: 'series' })
				const document = await existing(() => project.read(file))
				await project.write(file, {
					...document,
					formatVersion,
					entries: [
						chosen,
						...(document?.entries ?? []).filter(({ id }) => id !== chosen.id),
					],
				})
			}
			host.visualChanged(project.root)
		}
		async function prepareVisual(
			preparation: Awaited<ReturnType<typeof prepare>>,
		) {
			if (!started) {
				await preparation.volume(volumeId)
				summary = (await project.read(projectFiles.skeleton(volumeId))).overview
			}
			if (host.stages && !host.stages.includes('art')) {
				if (!started) queue.start(workId, work.chapterIds)
				if (
					host.stages.some((stage) => stage === 'writing' || stage === 'review')
				)
					queue.confirmVisual(workId)
				return
			}
			const inherited = await admitVisual(host, project, workId)
			await refresh()
			const bible = (await productionBible(project, volumeId, workId)).art
			const wizard = await readImportWizard(project)
			const references = wizard.references.map((cachePath, i) => ({
				id: `reference-${i + 1}`,
				cachePath,
			}))
			if (inherited) {
				if (!started) queue.start(workId, work.chapterIds)
				queue.confirmVisual(workId)
			} else if (
				references.length &&
				// 开关以即将确认时的作品设置为准（PRD-7）：上面 refresh 之后重读，
				// 创作者在准备期间改的开关在这里生效。
				!(await project.read(projectFiles.work(volumeId, workId))).settings
					.confirmWithReferences
			) {
				await confirmSeriesVisual(
					bible.style,
					{
						mainVisuals: references.slice(0, 1),
						supplemental: references.slice(1),
						characters: [],
					},
					{
						mainVisualId: references[0].id,
						supplementalIds: references.slice(1).map(({ id }) => id),
						characters: [],
					},
				)
				if (!started) queue.start(workId, work.chapterIds)
				queue.confirmVisual(workId)
			} else {
				const screeningConcurrency = await host.config.resolveTextConcurrency()
				const imported = await withUsage(project, workId, 'draw', () =>
					screenImportedIllustrations(
						project,
						JSON.stringify(bible),
						() => host.config.resolveRoleModel('illustration-screening'),
						{
							replay: projectReplay,
							signal: host.shutdown.signal,
							concurrency: screeningConcurrency,
						},
						bible.characters
							.filter(
								({ major, firstSeenChapter }) =>
									major &&
									firstSeenChapter &&
									work.chapterIds.includes(firstSeenChapter),
							)
							.map(({ id }) => id),
					),
				)
				const characterReferences = new Map<
					string,
					{ id: string; cachePath: string }
				>()
				for (const candidate of imported?.candidates ?? []) {
					const { characterId } = candidate
					if (characterId && !characterReferences.has(characterId))
						characterReferences.set(characterId, candidate)
				}
				pool = await art(host.shutdown.signal).candidates(
					bible,
					work.chapterIds,
					undefined,
					imported
						? references.filter(
								({ cachePath }) =>
									!wizard.selectedIllustrations.some(
										(id) => cachePath === `source/references/${id}.png`,
									),
							)
						: references,
					characterReferences,
				)
				const candidate = async ({
					id,
					cachePath,
				}: {
					id: string
					cachePath: string
				}) => ({
					id,
					cachePath: await cache(host, project, cachePath),
				})
				visual = {
					...(pool.mattingUnavailable ? { mattingUnavailable: true } : {}),
					...(imported && {
						importedIllustrations: {
							fallback: imported.fallback,
							...(imported.error ? { error: imported.error } : {}),
							selected: wizard.selectedIllustrations,
							recommended: imported.candidates
								.filter(({ recommended }) => recommended)
								.map(({ id }) => id),
							candidates: await Promise.all(imported.candidates.map(candidate)),
						},
					}),
					mainVisuals: await Promise.all(pool.mainVisuals.map(candidate)),
					supplemental: await Promise.all(pool.supplemental.map(candidate)),
					characters: await Promise.all(
						pool.characters.map(async (item) => {
							const character = bible.characters.find(
								({ id }) => id === item.characterId,
							)
							return {
								...item,
								characterName: character?.name,
								candidates: await Promise.all(item.candidates.map(candidate)),
							}
						}),
					),
				}
				if (imported) {
					pool.mainVisuals.push(...imported.candidates)
					pool.supplemental.push(...imported.candidates)
				}
				await refresh()
				if (!started) queue.start(workId, work.chapterIds)
			}
		}
		function prepareInBackground(run: () => Promise<void>) {
			if (preparing) return
			preparationState = { status: 'running' }
			preparing = host
				.runJob(run)
				.then(
					() => {
						preparationState = undefined
					},
					(error: unknown) => {
						preparationState = {
							status: 'failed',
							error: creatorCommandError(error),
						}
					},
				)
				.finally(() => {
					preparing = undefined
					emit()
				})
		}
		host.checkOpen()
		admitted = true
		if (
			preparation &&
			(!started || queue.snapshot(workId).phase === 'confirm-visual')
		)
			prepareInBackground(() => prepareVisual(preparation))
		emit()
		host.chapterRecords.set(workId, records)
		host.settingsRefreshers.add(refresh)
		return {
			workId,
			project,
			queue,
			snapshot,
			records,
			confirm: (input: CommandInput<'production.confirmVisual'>) =>
				host.runJob(async () => {
					const choices = pool
					if (
						snapshot().phase !== 'confirm-visual' ||
						!choices ||
						confirmingVisual
					)
						return fail(
							'invalid_config',
							'当前没有可提交的主视觉确认，请刷新后重试',
						)
					confirmingVisual = true
					try {
						await refresh()
						if (
							(await approvedVisual(project)) ||
							(await visualOwner(project)) !== workId
						) {
							host.visualChanged(project.root)
							fail('invalid_config', '系列主视觉确认状态已变化，请刷新后重试')
						}
						const style = (await productionBible(project, volumeId, workId)).art
							.style
						await confirmSeriesVisual(style, choices, input)
						queue.confirmVisual(workId)
						host.visualChanged(project.root)
						return snapshot()
					} finally {
						confirmingVisual = false
					}
				}),
			continue() {
				continuing ??= host
					.runJob(async () => {
						if (preparing) return snapshot()
						if (preparationState?.status === 'failed') {
							const preparation = await prepare(pausedAfterCrash)
							prepareInBackground(() => prepareVisual(preparation))
							return snapshot()
						}
						if (pausedAfterCrash) {
							const preparation = await prepare(true)
							if (!started && crashPaused(project, workId)) {
								prepareInBackground(() => prepareVisual(preparation))
								return snapshot()
							}
						}
						await refresh()
						queue.continue(workId)
						return snapshot()
					})
					.finally(() => {
						continuing = undefined
					})
				return continuing
			},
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
	host.loading++
	host.publishBusy()
	const result = open(host, workId)
		.catch((error) => {
			// Cleanup path: the open failure itself propagates via the rethrow
			// below; this only evicts the rejected session so a retry re-opens.
			host.sessions.delete(workId)
			throw error
		})
		.finally(() => {
			host.loading--
			host.publishBusy()
		})
	host.sessions.set(workId, result)
	return result
}
