import { isDeepStrictEqual } from 'node:util'
import { formatVersion, projectFiles } from '@novelive/format/model'
import type { CommandInput, CommandOutput, DraftRecord } from '../../contract'
import type { ContentRef, InputRef } from '../../contract/refs'
import type { Impact } from '../../contract/rework'
import { isFsError } from '../../fs-error'
import {
	adoptFormalAssetCandidate,
	contentRefForBytes,
	getAssetCandidate,
} from '../assets'
import { resolveInheritedBible } from '../bible'
import { consumeDraft, getDraft } from '../drafts'
import { ExecutionStore, type ProductionDemand } from '../execution'
import { illustrationSources, screenIllustrations } from '../gates'
import { prepareOutline } from '../outline'
import {
	commitDomainWrite,
	type DomainProject,
	validateDomainDocument,
} from '../project'
import { publishChapter } from '../publication'
import {
	createBatch,
	digest,
	invalid,
	preview,
	queueTargets,
	readBatch,
	scope,
	stopTarget,
} from '../rework'
import { prepareScript, stopExecution, withChapterWriteLock } from '../script'
import { outlineImpact } from './outline'

export { outlineActions } from './outline'

type Key = CommandInput<'editor.previewImpact'>
function find(p: DomainProject, { workId, draftId }: Key) {
	const row = p.database
		.prepare('SELECT * FROM crew_draft WHERE work_id=? AND draft_id=?')
		.get(workId, draftId)
	if (!row || row.kind === 'session') invalid('找不到对应草稿。')
	return (
		getDraft(p, {
			workId,
			kind: row.kind as DraftRecord['kind'],
			ownerId: String(row.owner_id),
			baseRevision: JSON.parse(String(row.base_revision)),
			partId: row.part_id ? String(row.part_id) : undefined,
		}) ?? invalid('草稿已释放。')
	)
}

function executions(
	p: DomainProject,
	workId: string,
	match: (input: InputRef) => boolean,
) {
	const entries = p.database
		.prepare(
			"SELECT execution_id FROM task_execution WHERE work_id=? AND task_kind IS NOT NULL AND status IN ('queued','held','running') ORDER BY rowid",
		)
		.all(workId)
	const store = new ExecutionStore(p)
	return entries.flatMap((e) => {
		const { executionId, sessionId, taskId, inputRef, batchId, status } =
			store.get(String(e.execution_id))
		if (!match(inputRef)) return []
		return [{ executionId, sessionId, taskId, inputRef, batchId, status }]
	})
}

async function prepare(p: DomainProject, key: Key) {
	const draft = find(p, key)
	const { workId, ownerId, content, kind, baseRevision } = draft
	const work = p.store.getWork(workId) ?? invalid('找不到作品。')
	const volumeId =
		p.store.getChapter(workId, ownerId)?.volumeId ?? work.volumeId
	const impact: Impact = {
		workId,
		impactRef: '',
		affectedTasks: [],
		targets: [],
		sceneIds: [],
		assetIds: [],
		sharedUses: [],
		successorMap: [],
		diff: [],
	}
	const { diff, targets, successorMap } = impact
	const ref = { workId, volumeId, chapterId: ownerId }
	const { visual, settings, outline, illustrations, edits, scenes, rewrite } =
		content
	const files = new Map<string, string | null>()
	let script: Awaited<ReturnType<typeof prepareScript>> | undefined
	let visualMetadata: Record<string, unknown> | undefined
	let layout: Awaited<ReturnType<typeof prepareOutline>> | undefined
	let affected: (input: InputRef) => boolean = () => false
	const add = (field: string, before: unknown, after: unknown) => {
		if (!isDeepStrictEqual(before, after))
			diff.push({
				field,
				before: JSON.stringify(before) ?? '',
				after: JSON.stringify(after) ?? '',
			})
	}
	if (
		[visual, settings, outline, illustrations, edits, scenes, rewrite].filter(
			Boolean,
		).length !== 1
	)
		invalid('一次提交一类改动。')
	if (
		(kind === 'settings') !== !!settings ||
		(kind === 'script' && !edits && !scenes && !rewrite)
	)
		invalid('草稿类型与内容不匹配。')
	if (edits || scenes || rewrite) {
		script = await prepareScript(p, draft, ref, impact)
		affected = (r) => r.chapterId === ownerId
		const uses = targets[0]?.steps.length
			? scope(p, { workId, chapterIds: [ownerId] }).targets.filter((t) =>
					t.uses.some((u) => impact.sceneIds.includes(u.sceneId)),
				)
			: []
		impact.assetIds = uses.map((t) => t.targetId)
		for (const t of uses)
			targets.push({
				originalId: t.targetId,
				actualId: t.targetId,
				status: t.stale ? 'stale' : 'used',
				sceneId: t.uses[0].sceneId,
				inputRef: t.inputRef,
				steps: ['chapter_paint'],
			})
		impact.sharedUses = uses
			.filter((t) => t.sharedUses.length)
			.map((t) => ({ assetId: t.targetId, uses: t.sharedUses }))
	} else if (visual) {
		const { assetId, candidateId, notes, tags, extra } = visual
		const a = p.store.getAsset(workId, assetId)
		if (!a || a.revision !== baseRevision) invalid('候选或画面基版已更新。')
		if (candidateId) {
			const c = getAssetCandidate(p, candidateId)
			if (
				!c ||
				c.workId !== workId ||
				c.assetId !== assetId ||
				c.state !== 'pending' ||
				c.targetRevision !== a.revision
			)
				invalid('候选或画面基版已更新。')
			add(
				assetId,
				a.currentContent?.contentId,
				contentRefForBytes(c.filePath, await p.readFile(c.filePath)).contentId,
			)
		}
		const nextMetadata: Record<string, unknown> = { ...a.metadata }
		if (notes !== undefined || tags !== undefined || extra !== undefined) {
			const workScope = { level: 'work' as const, volumeId, workId }
			const bible = await resolveInheritedBible(p, workScope)
			if (a.kind === 'style') {
				const currentStyle = bible.style[0]
				const prevNotes =
					currentStyle?.description ??
					(typeof a.metadata.description === 'string'
						? a.metadata.description
						: undefined)
				const prevTags =
					currentStyle?.negativePrompts ??
					(Array.isArray(a.metadata.negativePrompts)
						? a.metadata.negativePrompts
						: undefined)
				const prevExtra =
					currentStyle?.supplement ??
					(typeof a.metadata.extra === 'string' ? a.metadata.extra : undefined)
				if (notes !== undefined) {
					add(`${assetId}.notes`, prevNotes, notes)
					nextMetadata.description = notes
					nextMetadata.notes = notes
				}
				if (tags !== undefined) {
					add(`${assetId}.tags`, prevTags, tags)
					nextMetadata.negativePrompts = tags
					nextMetadata.tags = tags
				}
				if (extra !== undefined) {
					add(`${assetId}.extra`, prevExtra, extra)
					nextMetadata.supplement = extra
					nextMetadata.extra = extra
				}
				const styleFile = projectFiles.style(workScope)
				const localEntries = (await p.readOptional(styleFile))?.entries ?? []
				const baseEntry = currentStyle ?? {
					id: /^[a-z0-9][a-z0-9_-]*$/.test(assetId) ? assetId : 'main_visual',
					status: 'confirmed' as const,
					description: '',
				}
				const updatedStyle = {
					...baseEntry,
					...(notes !== undefined ? { description: notes } : {}),
					...(tags !== undefined ? { negativePrompts: tags } : {}),
					...(extra !== undefined ? { supplement: extra } : {}),
				}
				const idx = localEntries.findIndex((e) => e.id === updatedStyle.id)
				const nextEntries =
					idx === -1
						? [...localEntries, updatedStyle]
						: localEntries.map((e, i) => (i === idx ? updatedStyle : e))
				files.set(
					styleFile.path,
					`${JSON.stringify(
						validateDomainDocument(styleFile, {
							formatVersion,
							entries: nextEntries,
						}),
						null,
						'\t',
					)}\n`,
				)
			} else if (a.kind === 'character') {
				const characterId =
					typeof a.metadata.characterId === 'string'
						? a.metadata.characterId
						: assetId.split('/')[0]
				const outfitId =
					typeof a.metadata.outfitId === 'string'
						? a.metadata.outfitId
						: assetId.split('/')[1]
				const character = bible.character.find((c) => c.id === characterId)
				const outfit = outfitId
					? character?.costumes?.find((c) => c.id === outfitId)
					: undefined
				const prevNotes =
					outfit?.description ??
					(typeof a.metadata.notes === 'string'
						? a.metadata.notes
						: typeof a.metadata.description === 'string'
							? a.metadata.description
							: undefined)
				const prevTags = Array.isArray(a.metadata.tags)
					? a.metadata.tags
					: Array.isArray(a.metadata.negativePrompts)
						? a.metadata.negativePrompts
						: undefined
				const prevExtra =
					typeof a.metadata.extra === 'string' ? a.metadata.extra : undefined
				if (notes !== undefined) {
					add(`${assetId}.notes`, prevNotes, notes)
					nextMetadata.description = notes
					nextMetadata.notes = notes
				}
				if (tags !== undefined) {
					add(`${assetId}.tags`, prevTags, tags)
					nextMetadata.negativePrompts = tags
					nextMetadata.tags = tags
				}
				if (extra !== undefined) {
					add(`${assetId}.extra`, prevExtra, extra)
					nextMetadata.extra = extra
				}
				if (character && outfit && notes !== undefined) {
					const charFile = projectFiles.character(workScope, character.id)
					const localEntries = (await p.readOptional(charFile))?.entries ?? []
					const updatedCharacter = {
						...character,
						costumes: character.costumes?.map((c) =>
							c.id === outfit.id ? { ...c, description: notes } : c,
						),
					}
					const idx = localEntries.findIndex((e) => e.id === character.id)
					const nextEntries =
						idx === -1
							? [...localEntries, updatedCharacter]
							: localEntries.map((e, i) => (i === idx ? updatedCharacter : e))
					files.set(
						charFile.path,
						`${JSON.stringify(
							validateDomainDocument(charFile, {
								formatVersion,
								entries: nextEntries,
							}),
							null,
							'\t',
						)}\n`,
					)
				}
			} else {
				if (notes !== undefined) {
					add(`${assetId}.notes`, a.metadata.notes, notes)
					nextMetadata.description = notes
					nextMetadata.notes = notes
				}
				if (tags !== undefined) {
					add(`${assetId}.tags`, a.metadata.tags, tags)
					nextMetadata.negativePrompts = tags
					nextMetadata.tags = tags
				}
				if (extra !== undefined) {
					add(`${assetId}.extra`, a.metadata.extra, extra)
					nextMetadata.extra = extra
				}
			}
		}
		visualMetadata = nextMetadata
		const style = a.kind === 'style' ? a.currentContent?.contentId : undefined
		const dependencies = p.store
			.listAssets(workId)
			.filter(
				(d) =>
					d.assetId !== assetId &&
					(d.baseAssetId === assetId ||
						(style &&
							(d.metadata.styleRef as ContentRef | undefined)?.contentId ===
								style)),
			)
		impact.assetIds = dependencies.map((d) => d.assetId)
		for (const t of scope(p, { workId, assetIds: impact.assetIds }).targets) {
			targets.push({
				originalId: t.targetId,
				actualId: t.targetId,
				status: 'stale',
				inputRef: t.inputRef,
				steps: ['chapter_paint'],
			})
			if (t.uses.length > 1)
				impact.sharedUses.push({ assetId: t.targetId, uses: t.uses })
		}
		affected = (r) =>
			r.baseAssetId === assetId || (!!style && r.styleRef?.contentId === style)
	} else if (settings) {
		if (ownerId !== workId) invalid('设置不属于本作品。')
		const file = projectFiles.work(volumeId, workId)
		const doc = await p.read(file)
		const merged = { ...doc.settings }
		for (const [k, v] of Object.entries(settings)) {
			const prev = Reflect.get(doc.settings, k)
			const base = draft.baseFields?.[k]
			if (base === JSON.stringify(v)) continue
			if (
				baseRevision !== work.revision &&
				base !== JSON.stringify(prev) &&
				!isDeepStrictEqual(v, prev)
			)
				invalid('设置字段 ' + k + ' 已改变，请对照新版重新应用。')
			add(k, prev, v)
			Reflect.set(merged, k, v)
		}
		if (diff.length)
			targets.push({
				originalId: workId,
				actualId: workId,
				status: work.status,
				inputRef: { upstreamResultRefs: [] },
				steps: [],
			})
		files.set(
			file.path,
			JSON.stringify(
				validateDomainDocument(file, { ...doc, settings: merged }),
				null,
				'\t',
			) + '\n',
		)
	} else if (outline) {
		if (
			kind !== 'review' ||
			ownerId !== 'outline' ||
			baseRevision !==
				outline.baseRevisions.find((b) => b.workId === workId)?.outlineRevision
		)
			invalid('请使用本作品对应基版的目录回看草稿。')
		layout = await prepareOutline(p, workId, outline, 'impact')
		const own = layout.plans.get(workId)
		const changed = own
			? await outlineImpact.measure(p, impact, own)
			: new Set<string>()
		for (const [id, plan] of layout.plans) {
			const summary = (entries: typeof plan.before) =>
				new Map(
					entries.map(({ paragraphs, ...c }) => [
						c.chapterId,
						{ ...c, paragraphCount: paragraphs.length },
					]),
				)
			const before = summary(plan.before),
				after = summary(plan.after)
			for (const chapterId of new Set([...before.keys(), ...after.keys()]))
				add(`${id}:${chapterId}`, before.get(chapterId), after.get(chapterId))
		}
		for (const t of layout.queued) {
			const original = t.inputRef.chapterId
			if (!own || !original) continue
			const ids = own.redirects.get(original)?.successorIds ?? [original]
			add(
				`queued:${t.executionId}`,
				{ status: t.status, input: t.inputRef },
				own.after
					.filter(
						(c) => c.participatesInAdaptation && ids.includes(c.chapterId),
					)
					.map((c) => ({ chapterId: c.chapterId, revision: c.revision })),
			)
		}
		for (const [file, value] of layout.files)
			if (!diff.length)
				add(
					file,
					(await p.exists(file))
						? (await p.readFile(file)).toString('utf8')
						: null,
					value,
				)
		// 在途图可能尚未把结果挂到场次。按实际冻结的章输入匹配，
		// 不把单纯衔接改变的章扩成重画。
		const imageInputs = new Set(successorMap.map((t) => t.originalId))
		for (const e of own?.effects ?? [])
			if (e.participation) imageInputs.add(e.old.chapterId)
		affected = (r) =>
			!!r.chapterId && (r.assetId ? imageInputs : changed).has(r.chapterId)
	} else if (illustrations) {
		const rows = illustrationSources(p, workId)
		if (
			illustrations.length !== rows.length ||
			new Set(illustrations.map((c) => c.illustrationId)).size !== rows.length
		)
			invalid('请逐张核对插图。')
		for (const c of illustrations) {
			const row =
				rows.find((r) => r.illustrationId === c.illustrationId) ??
				invalid('插图已改变。')
			add(c.illustrationId, row.keep, c.selected)
			if (c.category !== undefined)
				add(`${c.illustrationId}.category`, row.category, c.category)
			if (c.note !== undefined)
				add(`${c.illustrationId}.note`, row.note, c.note)
			if (row.keep !== c.selected) {
				const used = p.database
					.prepare(
						"SELECT DISTINCT asset_id FROM asset_attempt WHERE work_id=? AND EXISTS (SELECT 1 FROM json_each(input_ref,'$.upstreamResultRefs') r WHERE json_extract(r.value,'$.contentId')=?)",
					)
					.all(workId, c.illustrationId)
				for (const entry of used) {
					const assetId = String(entry.asset_id)
					if (!impact.assetIds.includes(assetId)) impact.assetIds.push(assetId)
				}
			}
		}
	}
	if (diff.length)
		impact.affectedTasks = executions(p, workId, affected).filter(
			(t) => t.status === 'running',
		)
	impact.impactRef = digest([draft, impact, work.revision])
	return { draft, impact, ref, script, files, layout, visualMetadata }
}
export async function previewImpact(p: DomainProject, key: Key) {
	return (await prepare(p, key)).impact
}

function draftSyncPath(workId: string, chapterId: string) {
	return `.novelive/draft-sync/${encodeURIComponent(workId)}-${encodeURIComponent(chapterId)}.txt`
}

export async function retryDraftPublication(
	p: DomainProject,
	workId: string,
	chapterId: string,
) {
	return p.locks.withLock(`draft-sync:${workId}:${chapterId}`, async () => {
		const path = draftSyncPath(workId, chapterId)
		const pendingRevision = async () => {
			try {
				return Number((await p.readFile(path)).toString('utf8'))
			} catch (error) {
				if (isFsError(error, 'ENOENT')) return undefined
				throw error
			}
		}
		const revision = await pendingRevision()
		if (revision === undefined) return
		const chapter = p.store.getChapter(workId, chapterId)
		const result =
			chapter?.revision === revision
				? await publishChapter(p, chapter, 'draft', revision)
				: undefined
		await withChapterWriteLock(p, workId, chapterId, async () => {
			if ((await pendingRevision()) === revision) await p.removeFile(path)
		})
		return result
	})
}

export async function applyDraft(
	p: DomainProject,
	i: CommandInput<'editor.applyDraft'>,
) {
	const { workId, choice, impactRef } = i
	const demands: ProductionDemand[] = [],
		cancel: (() => void)[] = [],
		abortSessionIds: string[] = []
	const receipt: CommandOutput<'editor.applyDraft'> = {
		workId,
		impactRef,
		writes: [],
		batchIds: [],
		executions: [],
	}
	const key = find(p, i)
	const result = await withChapterWriteLock(
		p,
		workId,
		key.ownerId,
		async () => {
			const { draft, impact, ref, script, files, layout, visualMetadata } =
				await prepare(p, i)
			if (impactRef !== impact.impactRef)
				invalid('影响清单已变化，请对照新版重新预览。')
			const { visual, illustrations, settings } = draft.content
			if (!!choice !== !!impact.affectedTasks.length)
				invalid('仅有在途影响时，请选择重启或按原输入完成。')
			const redraw = new Set(i.redraw ? (i.targetIds ?? impact.assetIds) : [])
			if (
				(!i.redraw && i.targetIds) ||
				[...redraw].some((id) => !impact.assetIds.includes(id))
			)
				invalid('不得启动影响清单以外的重画。')
			if (!impact.diff.length) return
			function schedule() {
				if (!isDeepStrictEqual(find(p, i), draft)) invalid('草稿在提交时改变。')
				consumeDraft(p, draft)
				const restart = new Set<string>()
				const own = layout?.plans.get(workId)
				const included = new Set(
					own?.after
						.filter((c) => c.participatesInAdaptation)
						.map((c) => c.chapterId),
				)
				const scheduled = new Set<string>()
				const delivered = own && outlineImpact.delivered(own, impact)
				// 队列尚未消费输入，随目录改派；只有运行中的任务才需选择处置。
				for (const t of [...impact.affectedTasks, ...(layout?.queued ?? [])]) {
					const row = p.database
						.prepare('SELECT status FROM task_execution WHERE execution_id=?')
						.get(t.executionId)
					if (row?.status !== t.status) invalid('在途任务已改变。')
					const original = t.inputRef.chapterId
					const actual = original
						? (own?.redirects.get(original)?.successorIds ?? [original]).filter(
								(id) => !own || included.has(id),
							)
						: []
					const removing = !!original && !actual.length
					if (t.status === 'running' && choice !== 'restart_new') {
						p.database
							.prepare('INSERT OR IGNORE INTO detached_execution VALUES(?)')
							.run(t.executionId)
						continue
					}
					if (
						t.batchId &&
						p.database
							.prepare('SELECT 1 FROM rework_target WHERE execution_id=?')
							.get(t.executionId)
					) {
						const { plan } = readBatch(p, workId, t.batchId)
						cancel.push(stopTarget(p, workId, t.executionId))
						if (removing) continue
						if (t.inputRef.assetId) {
							if (own && scheduled.has(t.inputRef.assetId)) continue
							scheduled.add(t.inputRef.assetId)
							const next = preview(p, {
								workId,
								actionKind: 'batch_redraw',
								targets: [t.inputRef.assetId],
								reason: plan.reason,
								count: plan.count,
								referenceIds: plan.referenceIds,
							})
							const id = createBatch(
								p,
								own ? outlineImpact.bindImages(own, next, original) : next,
							)
							demands.push(...queueTargets(p, workId, id))
							receipt.batchIds.push(id)
							redraw.delete(t.inputRef.assetId)
							continue
						}
						if (original) {
							const ids = actual.filter(
								(id) =>
									!(delivered && outlineImpact.absorb(delivered, id, plan)) &&
									(!own || !scheduled.has(`${plan.actionKind}:${id}`)),
							)
							if (!ids.length) continue
							for (const id of ids) {
								scheduled.add(`${plan.actionKind}:${id}`)
								if (plan.actionKind === 'restage_chapter') restart.delete(id)
							}
							const next = preview(p, {
								workId,
								actionKind: plan.actionKind,
								targets: ids,
								reason: plan.reason,
							})
							const id = createBatch(p, next)
							demands.push(...queueTargets(p, workId, id))
							receipt.batchIds.push(id)
							continue
						}
					} else if (t.status === 'running') {
						cancel.push(() => stopExecution(t.executionId))
						if (t.sessionId) abortSessionIds.push(t.sessionId)
					} else {
						p.database
							.prepare(
								"UPDATE task_execution SET status='superseded',finished_at=? WHERE execution_id=?",
							)
							.run(Date.now(), t.executionId)
					}
					if (removing) continue
					if (t.inputRef.assetId) {
						if (!own || !scheduled.has(t.inputRef.assetId))
							redraw.add(t.inputRef.assetId)
					} else
						for (const id of actual)
							if (!own || !scheduled.has(`restage_chapter:${id}`))
								restart.add(id)
				}
				if (own && delivered)
					for (const c of own.after) {
						const { chapterId } = c
						const job = delivered.get(chapterId)
						if (!job || !included.has(chapterId)) continue
						if (job.steps.has('chapter_direct')) restart.delete(chapterId)
						const plan = outlineImpact.deliveryPlan(p, workId, chapterId, job)
						if (!plan) continue
						const id = createBatch(p, plan)
						demands.push(...queueTargets(p, workId, id))
						receipt.batchIds.push(id)
					}
				for (const [actionKind, ids] of [
					['restage_chapter', restart],
					['batch_redraw', redraw],
				] as const) {
					if (!ids.size) continue
					const plan = preview(p, {
						workId,
						targets: [...ids],
						actionKind,
						reason: '按正式应用后的新依据重新制作。',
					})
					const id = createBatch(
						p,
						own && actionKind === 'batch_redraw'
							? outlineImpact.bindImages(own, plan)
							: plan,
					)
					demands.push(...queueTargets(p, workId, id))
					receipt.batchIds.push(id)
				}
				receipt.decision = choice ?? (redraw.size ? 'redraw' : 'apply')
			}
			if (visual) {
				const a =
					p.store.getAsset(workId, visual.assetId) ?? invalid('正式图已移除。')
				const metadata = visualMetadata ?? a.metadata
				if (visual.candidateId) {
					const adopted = await adoptFormalAssetCandidate(p, {
						workId,
						volumeId: ref.volumeId,
						assetId: visual.assetId,
						candidateId: visual.candidateId,
						targetRevision: a.revision,
						metadata,
						extraFiles: files.size ? files : undefined,
						onRecord: schedule,
					})
					receipt.writes.push({
						kind: 'asset',
						id: a.assetId,
						revision: adopted.revision,
						contentRef: adopted.currentContent,
					})
				} else {
					await commitDomainWrite(p, {
						files,
						record() {
							const revised = p.store.upsertAsset({
								...a,
								revision: a.revision + 1,
								metadata,
							})
							receipt.writes.push({
								kind: 'asset',
								id: a.assetId,
								revision: revised.revision,
								...(revised.currentContent
									? { contentRef: revised.currentContent }
									: {}),
							})
							schedule()
						},
					})
				}
			} else {
				const toWrite = script?.files ?? layout?.files ?? files
				if (script) {
					const nextRevision =
						(p.store.getChapter(workId, ref.chapterId)?.revision ?? 0) + 1
					toWrite.set(
						draftSyncPath(workId, ref.chapterId),
						String(nextRevision),
					)
				}
				await commitDomainWrite(p, {
					files: toWrite,
					record() {
						if (script) {
							const { revision, ruleId } = script.record()
							receipt.writes.push({
								kind: 'chapter',
								id: ref.chapterId,
								chapterId: ref.chapterId,
								revision,
							})
							if (ruleId) receipt.ruleId = ruleId
						} else if (layout) receipt.writes.push(...layout.record())
						else {
							if (illustrations)
								screenIllustrations(
									p,
									workId,
									illustrations.map((c) => ({
										illustrationId: c.illustrationId,
										keep: c.selected,
										...(c.category !== undefined
											? { category: c.category }
											: {}),
										...(c.note !== undefined ? { note: c.note } : {}),
									})),
									'user',
								)
							receipt.writes.push({
								kind: settings ? 'settings' : 'illustrations',
								id: workId,
								revision: p.store.bumpWorkRevision(workId),
							})
						}
						schedule()
					},
				})
			}
			return script ? ref : undefined
		},
	)
	for (const abort of cancel) abort()
	receipt.executions = executions(p, workId, () => true).filter((t) =>
		demands.some((d) => d.executionId === t.executionId),
	)
	if (!result) return { receipt, demands, abortSessionIds }
	try {
		const published = await retryDraftPublication(p, workId, result.chapterId)
		if (!published) return { receipt, demands, abortSessionIds }
		const { publication, changed } = published
		receipt.publicationId =
			publication.chapterRevision === receipt.writes[0].revision
				? publication.publicationId
				: null
		const update = changed
			? {
					chapterId: result.chapterId,
					chapterRevision: publication.chapterRevision,
					publicationId: publication.publicationId,
				}
			: undefined
		return { receipt, demands, abortSessionIds, update }
	} catch (syncFailure) {
		return {
			receipt,
			demands,
			abortSessionIds,
			syncFailure: { cause: syncFailure },
		}
	}
}
