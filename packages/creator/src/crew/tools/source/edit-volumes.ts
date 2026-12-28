import { isDeepStrictEqual } from 'node:util'
import {
	arr,
	int,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { formatVersion, projectFiles } from '@novelive/format/model'
import {
	defineCrewTool,
	recordExecutedAction,
	sanitizeCardText,
} from '../../../agent-runtime'
import {
	chapterDisplayLabel,
	paragraphDisplayLabel,
} from '../../../domain/assets'
import { currentGate } from '../../../domain/gates'
import {
	bumpOutlineRevision,
	outlineOrder,
	outlineRevision,
	prepareOutline,
	recordOutlineRedirects,
} from '../../../domain/outline'
import {
	type ChapterRecord,
	chapterResourceLockKey,
	commitDomainWrite,
	DomainProjectError,
} from '../../../domain/project'
import { remapChapters } from '../../../domain/source'
import {
	errorCard,
	errorResult,
	joinChapterParagraphs,
	loadChapterParagraphsFromDisk,
	makeParagraphId,
	readOptionalText,
	resequenceChapters,
	translateSourceError,
	updateWorkChapterIdsIfPresent,
} from './helpers'
import type { SourceEditVolumesDetails, SourceToolsContext } from './types'

const ENTITY_ID_RE = /^[a-z0-9][a-z0-9_-]*$/
const VOLUME_ACTION_LABELS: Record<string, string> = {
	rename_chapter: '重命名章节',
	rename_chapters: '统一改章名',
	move_chapter: '移动章节',
	split_chapter: '拆分章节',
	merge_chapters: '合并章节',
	exclude_chapters: '排除章节',
	skip_chapters: '不参与改编',
	reorder_chapters: '调整章节顺序',
}

const excludedChapters = arr(
	obj({
		volumeId: str({ minLength: 1 }),
		chapterId: str({ minLength: 1 }),
		title: str({ minLength: 1 }),
	}),
	{
		minItems: 1,
		description: '从 source_read 当前清单逐项复制，包含完整原标题。',
	},
)
const titles = arr(
	obj({ chapterId: str({ minLength: 1 }), title: str({ minLength: 1 }) }),
	{ description: 'rename_chapters 用：每章的新标题，一次给全。' },
)
const workTitle = str({
	minLength: 1,
	description: 'rename_chapters 用：作品的新名字，不改就不填。',
})
const producerParams = obj({
	action: oneOf(['exclude_chapters', 'rename_chapters']),
	chapters: opt(excludedChapters),
	titles: opt(titles),
	workTitle: opt(workTitle),
})
const renameDescription =
	'改章名或作品名用 rename_chapters，要改的一次放进 titles，作品名填 workTitle；正文和已发布内容不受影响。'
const excludeDescription =
	'仅当用户明确要求删除或排除目录项时，先用 source_read 核对卷章和标题，用 exclude_chapters 一次传入全部指定章节（chapters）。目录确认前移除目录项，确认后只取消参与改编；保留原始出处，不向邻章拼接段落。禁止用合并代替删除。'

const sourceEditVolumesParams = obj({
	action: oneOf([
		'rename_chapter',
		'rename_chapters',
		'move_chapter',
		'split_chapter',
		'merge_chapters',
		'exclude_chapters',
		'skip_chapters',
		'reorder_chapters',
	]),
	titles: opt(titles),
	workTitle: opt(workTitle),
	chapterId: opt(str({ minLength: 1 })),
	title: opt(str({ minLength: 1 })),
	targetVolumeId: opt(str({ minLength: 1 })),
	targetSeq: opt(int({ minimum: 1 })),
	splitBeforeParagraphId: opt(str({ minLength: 1 })),
	newChapterId: opt(str({ minLength: 1 })),
	newChapterTitle: opt(str({ minLength: 1 })),
	primaryChapterId: opt(str({ minLength: 1 })),
	secondaryChapterId: opt(str({ minLength: 1 })),
	mergedTitle: opt(str({ minLength: 1 })),
	chapterOrder: opt(arr(str({ minLength: 1 }))),
	chapters: opt(excludedChapters),
})

async function excludeChapters(
	{ project, workId, sessionId }: SourceToolsContext,
	action: 'exclude_chapters' | 'skip_chapters',
	chapters: Static<typeof excludedChapters> | undefined,
	signal?: AbortSignal,
) {
	if (!chapters?.length)
		throw new DomainProjectError(
			'conflict',
			'请从章节清单中指定要排除的卷、章和标题。',
		)
	const chapterIds = chapters.map((c) => c.chapterId)
	if (new Set(chapterIds).size !== chapters.length)
		throw new DomainProjectError('conflict', '待排除的章节重复，请核对清单。')
	for (const { volumeId, chapterId, title } of chapters) {
		const current = project.store.getChapter(workId, chapterId)
		if (current?.volumeId !== volumeId || current.title !== title)
			throw new DomainProjectError(
				'conflict',
				'待排除章节的卷、章或标题与当前目录不符，请重新读取清单。',
			)
	}
	const confirmed =
		currentGate(project, workId, 'outline')?.status === 'completed'
	// 留在目录里只取消改编：创作者在目录页一点就能改回。
	const listed = confirmed || action === 'skip_chapters'
	const layout = await prepareOutline(project, workId, {
		baseRevisions: [
			{ workId, outlineRevision: outlineRevision(project, workId) },
		],
		...(listed
			? {
					participation: [
						{ workId, chapterIds, participatesInAdaptation: false },
					],
				}
			: { changes: [{ workId, kind: 'exclude', chapterIds }] }),
	})
	const plan = layout.plans.get(workId)
	if (
		!plan ||
		(listed &&
			plan.before.some(
				(c) => chapterIds.includes(c.chapterId) && !c.participatesInAdaptation,
			))
	)
		throw new DomainProjectError(
			'conflict',
			'所选章节中有已排除的章节，请重新核对清单。',
		)
	const remaining = plan.after.filter((c) => c.participatesInAdaptation).length
	if (!remaining)
		throw new DomainProjectError('conflict', '请至少保留一章参与改编。')
	const titles = chapters.map((c) => `「${c.title}」`).join('、')
	const summaryText = listed
		? `${confirmed ? '目录已经确认，' : ''}已取消${titles}参与改编，仍有 ${remaining} 章参与。目录和原文不变。`
		: `已从目录移除${titles}，目录由 ${plan.before.length} 章变为 ${plan.after.length} 章。保留原始出处，未合并正文。`
	const { proposal, workRevision } = await commitDomainWrite(project, {
		files: layout.files,
		record() {
			signal?.throwIfAborted()
			layout.record()
			const workRevision = project.store.bumpWorkRevision(workId)
			const { proposal } = recordExecutedAction(project, {
				workId,
				sessionId,
				actionKind: 'source_edit_volumes:exclude_chapters',
				targetKind: 'work',
				targetId: workId,
				targetRevision: workRevision,
				title: VOLUME_ACTION_LABELS[action],
				summary: summaryText,
				change: {
					kind: 'text',
					before: titles,
					after: listed ? '不参与改编' : '从目录移除',
				},
			})
			return { proposal, workRevision }
		},
	})
	return {
		content: [{ type: 'text' as const, text: summaryText }],
		details: {
			ok: true,
			action,
			proposalId: proposal.proposalId,
			workRevision,
			affectedChapterIds: chapterIds,
			summaryText,
		},
	}
}

async function renameChapters(
	{ project, workId, sessionId }: SourceToolsContext,
	{ titles = [], workTitle }: Static<typeof sourceEditVolumesParams>,
	signal?: AbortSignal,
) {
	const old = new Map(
		project.store.listChapters(workId).map((c) => [c.chapterId, c.title]),
	)
	const missing = titles.find(({ chapterId }) => !old.has(chapterId))
	if (missing)
		throw new DomainProjectError(
			'not_found',
			`目录里没有编号为 ${missing.chapterId} 的章节，请核对清单。`,
		)
	const changed = titles.filter((c) => old.get(c.chapterId) !== c.title.trim())
	const previous = project.store.getWork(workId)?.title ?? ''
	const renamed = workTitle?.trim()
	const work = renamed && renamed !== previous ? renamed : undefined
	if (!changed.length && !work)
		return {
			content: [{ type: 'text' as const, text: '标题已经是这样，没有改动。' }],
			details: { ok: true, action: 'rename_chapters' as const },
		}
	const layout = await prepareOutline(project, workId, {
		baseRevisions: [
			{ workId, outlineRevision: outlineRevision(project, workId) },
		],
		renames: [
			...(work
				? [{ kind: 'work' as const, id: workId, workId, title: work }]
				: []),
			...changed.map(({ chapterId, title }) => ({
				kind: 'chapter' as const,
				id: chapterId,
				workId,
				title,
			})),
		],
	})
	const lines = (pick: (id: string, next: string) => string) =>
		[
			...(work ? [`《${pick('', work)}》`] : []),
			...changed.map((c) => pick(c.chapterId, c.title.trim())),
		].join('\n')
	const summaryText = [
		work && `作品名改为《${work}》`,
		changed.length && `改好 ${changed.length} 个章名`,
	]
		.filter(Boolean)
		.join('，')
	const { proposal, workRevision } = await commitDomainWrite(project, {
		files: layout.files,
		record() {
			signal?.throwIfAborted()
			layout.record()
			const workRevision = project.store.bumpWorkRevision(workId)
			const { proposal } = recordExecutedAction(project, {
				workId,
				sessionId,
				actionKind: 'source_edit_volumes:rename_chapters',
				targetKind: 'work',
				targetId: workId,
				targetRevision: workRevision,
				title: VOLUME_ACTION_LABELS.rename_chapters,
				summary: summaryText,
				change: {
					kind: 'text',
					before: lines((id) => (id ? (old.get(id) ?? '') : previous)),
					after: lines((_, next) => next),
				},
			})
			return { proposal, workRevision }
		},
	})
	return {
		content: [{ type: 'text' as const, text: `${summaryText}。` }],
		details: {
			ok: true,
			action: 'rename_chapters' as const,
			proposalId: proposal.proposalId,
			workRevision,
			affectedChapterIds: changed.map((c) => c.chapterId),
			summaryText,
		},
	}
}

function invalidOrder(message: string): never {
	throw new DomainProjectError('conflict', message)
}

function planChapterOrder(
	before: ChapterRecord[],
	{
		action,
		chapterId,
		targetVolumeId,
		targetSeq,
		chapterOrder,
	}: Static<typeof sourceEditVolumesParams>,
) {
	if (action === 'move_chapter') {
		if (!chapterId || !targetVolumeId || !ENTITY_ID_RE.test(targetVolumeId))
			invalidOrder('移动章节需要提供章节与有效的目标分卷编号。')
		if (
			targetSeq !== undefined &&
			(!Number.isSafeInteger(targetSeq) || targetSeq < 1)
		)
			invalidOrder('目标序号必须为正整数。')
		const index = before.findIndex((c) => c.chapterId === chapterId)
		if (index === -1) invalidOrder('找不到指定章节，无法移动。')
		const source = before[index]
		const target = { ...source, volumeId: targetVolumeId }
		const seq = Math.min(targetSeq ?? index + 1, before.length)
		const after = before.slice()
		after.splice(index, 1)
		after.splice(seq - 1, 0, target)
		return { after, move: { source, target, seq } }
	}
	if (
		!chapterOrder?.length ||
		chapterOrder.length !== before.length ||
		new Set(chapterOrder).size !== before.length
	)
		invalidOrder(
			'章节排序列表必须完整包含当前作品的全部章节，且不能重复或遗漏。',
		)
	const byId = new Map(before.map((c) => [c.chapterId, c]))
	const after = chapterOrder.map(
		(id) =>
			byId.get(id) ?? invalidOrder('章节排序列表含有不属于当前作品的章节。'),
	)
	return { after }
}

async function changeChapterOrder(
	{ project, workId, sessionId, volumeId: home }: SourceToolsContext,
	params: Static<typeof sourceEditVolumesParams>,
	signal?: AbortSignal,
) {
	const { action } = params
	const work = project.store.getWork(workId)
	if (!work || work.volumeId !== home)
		invalidOrder('当前作品与所属分卷不符，请重新读取目录。')
	const base = outlineRevision(project, workId)
	const order = outlineOrder(project, workId)
	const { chapters: before, skipped } = order
	const { after, move } = planChapterOrder(before, params)
	// 编排目录的分卷共用所属作品的工作文档；实际跨卷迁移必须有两份独立的工作文档。
	const sections = new Map(
		project.database
			.prepare(`SELECT section.value->>'$.volumeId' AS id, section.value->>'$.title' AS title
		FROM work w, json_each(w.outline_sections) section, json_each(section.value,'$.workIds') owner
		WHERE w.work_id=? AND owner.value=w.work_id`)
			.all(workId)
			.map((row) => [String(row.id), String(row.title)]),
	)
	const physical = (volumeId: string) =>
		sections.has(volumeId) ? home : volumeId
	const crossing = move && move.source.volumeId !== move.target.volumeId
	if (
		move &&
		crossing &&
		(sections.has(move.source.volumeId) || sections.has(move.target.volumeId))
	)
		invalidOrder('跨卷移动需要两卷都包含该作品的独立目录。')
	const series = await project.read(projectFiles.series)
	const byVolume = (chapters: ChapterRecord[]) => {
		const groups = new Map<string, string[]>([[home, []]])
		for (const c of chapters) {
			const id = physical(c.volumeId)
			let ids = groups.get(id)
			if (!ids) {
				ids = []
				groups.set(id, ids)
			}
			if (!skipped.has(c.chapterId)) ids.push(c.chapterId)
		}
		return groups
	}
	const current = byVolume(before)
	const next = byVolume(after)
	const files = new Map<string, string | Uint8Array | null>()
	const names = new Map(sections)
	for (const id of new Set([...current.keys(), ...next.keys()])) {
		signal?.throwIfAborted()
		if (!series.volumeIds.includes(id))
			invalidOrder('指定分卷不在当前系列中，请重新读取目录。')
		const volume = await project.read(projectFiles.volume(id))
		if (volume.volumeId !== id || !volume.workIds.includes(workId))
			invalidOrder('指定分卷不包含当前作品，请重新读取目录。')
		const path = projectFiles.work(id, workId)
		const doc = await project.read(path)
		if (
			doc.workId !== workId ||
			!isDeepStrictEqual(doc.chapterIds, current.get(id) ?? [])
		)
			invalidOrder('作品文档与当前章节目录不符，无法调整顺序。')
		names.set(id, volume.title)
		const chapterIds = next.get(id) ?? []
		if (!isDeepStrictEqual(doc.chapterIds, chapterIds))
			files.set(
				path.path,
				`${JSON.stringify({ ...doc, chapterIds }, null, '\t')}\n`,
			)
	}
	for (const source of before) {
		signal?.throwIfAborted()
		const path = projectFiles.chapter(source)
		const chapter = await project.read(path)
		if (chapter.chapterId !== source.chapterId)
			invalidOrder('章节文档与目录不符，无法调整顺序。')
		if (!move || !crossing || source !== move.source) {
			for (const sceneId of chapter.sceneIds) {
				signal?.throwIfAborted()
				if (!(await project.exists(projectFiles.scene(source, sceneId))))
					invalidOrder('章节引用的场景文件缺失，无法调整顺序。')
			}
			continue
		}
		const destination = projectFiles.chapter(move.target)
		if (await project.exists(destination.path))
			invalidOrder('目标卷中已存在同名章节文件，无法移动。')
		files.set(destination.path, `${JSON.stringify(chapter, null, '\t')}\n`)
		for (const sceneId of chapter.sceneIds) {
			signal?.throwIfAborted()
			const oldPath = projectFiles.scene(source, sceneId)
			const newPath = projectFiles.scene(move.target, sceneId)
			if (await project.exists(newPath))
				invalidOrder('目标卷中已存在同名场景文件，无法移动。')
			files.set(newPath, await project.readFile(oldPath))
			files.set(oldPath, null)
		}
		files.set(path.path, null)
	}
	signal?.throwIfAborted()
	if (
		after.every(
			(c, i) => c.chapterId === before[i].chapterId && c.seq === i + 1,
		) &&
		!crossing
	) {
		const summaryText = '目录已经是指定顺序，没有改动。'
		return {
			content: [{ type: 'text' as const, text: summaryText }],
			details: { ok: true, action, summaryText, affectedChapterIds: [] },
		}
	}
	const position = (c: ChapterRecord, seq: number) =>
		`「${names.get(c.volumeId)}」（全书第 ${seq} 章）`
	const summaryText = move
		? `已将章节「${move.source.title}」移动至${position(move.target, move.seq)}。`
		: `已完成全书 ${after.length} 个章节的顺序重排。`
	const { proposal, workRevision } = await commitDomainWrite(project, {
		files,
		signal,
		precondition() {
			const latest = project.store.getWork(workId)
			if (
				latest?.revision !== work.revision ||
				latest.volumeId !== home ||
				outlineRevision(project, workId) !== base ||
				!isDeepStrictEqual(outlineOrder(project, workId), order)
			)
				invalidOrder('作品或目录已经改变，请重新读取目录后重试。')
		},
		record() {
			resequenceChapters(project, workId, after, signal)
			remapChapters(project.database, workId)
			bumpOutlineRevision(project, workId)
			const workRevision = project.store.bumpWorkRevision(workId)
			const { proposal } = recordExecutedAction(project, {
				workId,
				sessionId,
				actionKind: `source_edit_volumes:${action}`,
				targetKind: 'work',
				targetId: workId,
				targetRevision: workRevision,
				title: move ? '移动章节位置' : '重排章节顺序',
				summary: summaryText,
				change: {
					kind: 'text',
					before: move
						? position(move.source, move.source.seq)
						: before.map((c) => c.title).join('、'),
					after: move
						? position(move.target, move.seq)
						: after.map((c) => c.title).join('、'),
				},
			})
			return { proposal, workRevision }
		},
	})
	return {
		content: [{ type: 'text' as const, text: summaryText }],
		details: {
			ok: true,
			action,
			proposalId: proposal.proposalId,
			workRevision,
			affectedChapterIds: move
				? [move.source.chapterId]
				: after.map((c) => c.chapterId),
			summaryText,
		},
	}
}

export function createSourceEditVolumesTool(ctx: SourceToolsContext) {
	const sourceEditVolumesTool = defineCrewTool<
		typeof sourceEditVolumesParams,
		SourceEditVolumesDetails
	>({
		name: 'source_edit_volumes',
		label: '调整分卷与分章结构',
		description:
			ctx.role === 'producer'
				? excludeDescription + renameDescription
				: `${excludeDescription}${renameDescription}初次整理时，书名页、版权页、简介、后记等没有剧情的章节用 skip_chapters（同样传 chapters）标为不参与改编，仍留在目录供创作者改回。资料员还可跨卷移动、按段落拆分或重排章节；merge_chapters 仅用于将相邻两章正文合为一章。`,
		parameters:
			ctx.role === 'producer' ? producerParams : sourceEditVolumesParams,
		executionMode: 'sequential',
		replay: 'never',
		async execute(_toolCallId, params, signal) {
			if (
				ctx.role !== 'archivist' &&
				!(
					ctx.role === 'producer' &&
					['exclude_chapters', 'rename_chapters'].includes(params.action)
				)
			) {
				const msg = '仅资料员可调整分卷与分章结构，制片只能排除章节和改名。'
				return errorResult(msg, {
					ok: false,
					action: params.action,
					errorMessage: msg,
				})
			}

			try {
				// 除作品级 source 锁外，本操作触及的每个章节还须持有与编辑器、剧本
				// 写入共用的 chapter 资源锁，否则与 ProjectEditor.editLine 等并发时会
				// 读到陈旧场景文本并搬移/删除它，静默丢失已保存的编辑。
				const affectedChapterIds = [
					params.chapterId,
					params.newChapterId,
					params.primaryChapterId,
					params.secondaryChapterId,
					...(params.chapterOrder ?? []),
					...(params.chapters?.map((c) => c.chapterId) ?? []),
					...(params.titles?.map((c) => c.chapterId) ?? []),
				].filter((id): id is string => id !== undefined)
				return await ctx.project.locks.withLocks(
					[
						`source:${ctx.workId}`,
						...([
							'exclude_chapters',
							'skip_chapters',
							'rename_chapters',
							'move_chapter',
							'reorder_chapters',
						].includes(params.action)
							? [`decision:${ctx.workId}`, `settings:${ctx.workId}`]
							: []),
						...affectedChapterIds.map((chapterId) =>
							chapterResourceLockKey(ctx.workId, chapterId),
						),
					],
					async () => {
						signal?.throwIfAborted()
						if (params.action === 'rename_chapters')
							return renameChapters(ctx, params, signal)
						if (
							params.action === 'exclude_chapters' ||
							params.action === 'skip_chapters'
						)
							return excludeChapters(
								ctx,
								params.action,
								params.chapters,
								signal,
							)
						if (
							params.action === 'move_chapter' ||
							params.action === 'reorder_chapters'
						)
							return changeChapterOrder(ctx, params, signal)
						const allChapters = ctx.project.store.listChapters(ctx.workId)
						const findChapter = (id: string) =>
							allChapters.find((item) => item.chapterId === id)

						if (params.action === 'rename_chapter') {
							if (!params.chapterId || !params.title) {
								const msg = '重命名章节需要提供章节与新标题。'
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: msg,
								})
							}
							const target = findChapter(params.chapterId)
							if (!target) {
								const msg = `找不到章节「${params.chapterId}」，无法重命名。`
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: '找不到指定章节，无法重命名。',
								})
							}
							const previousTitle = target.title
							const chapterPath = projectFiles.chapter({
								volumeId: target.volumeId,
								workId: ctx.workId,
								chapterId: target.chapterId,
							})
							const chapterDoc = await ctx.project.readOptional(chapterPath)
							signal?.throwIfAborted()
							const title = params.title
							const summaryText = `已将章节「${previousTitle}」重命名为「${params.title}」。`

							const { proposal, workRevision } =
								await ctx.project.withFileRollback(signal, async (files) => {
									if (chapterDoc)
										await files.write(chapterPath, { ...chapterDoc, title })
									return ctx.project.store.runInTransaction(() => {
										signal?.throwIfAborted()
										ctx.project.store.upsertChapter({
											workId: ctx.workId,
											chapterId: target.chapterId,
											volumeId: target.volumeId,
											title,
											seq: target.seq,
											status: target.status,
											published: target.published,
											revision: target.revision,
										})
										remapChapters(ctx.project.database, ctx.workId)
										bumpOutlineRevision(ctx.project, ctx.workId)
										const workRevision = ctx.project.store.bumpWorkRevision(
											ctx.workId,
										)
										const { proposal } = recordExecutedAction(ctx.project, {
											workId: ctx.workId,
											sessionId: ctx.sessionId,
											actionKind: 'source_edit_volumes:rename_chapter',
											targetKind: 'work',
											targetId: ctx.workId,
											targetRevision: workRevision,
											title: '章节重命名',
											summary: summaryText,
											change: {
												kind: 'text',
												before: previousTitle,
												after: title,
											},
										})

										return { proposal, workRevision }
									})
								})
							return {
								content: [{ type: 'text', text: summaryText }],
								details: {
									ok: true,
									action: params.action,
									proposalId: proposal.proposalId,
									workRevision,
									affectedChapterIds: [target.chapterId],
									summaryText,
								},
							}
						}

						if (params.action === 'split_chapter') {
							if (
								!params.chapterId ||
								!params.splitBeforeParagraphId ||
								!params.newChapterTitle
							) {
								const msg = '拆分章节需要提供原章节、拆分点段落与新章节标题。'
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: msg,
								})
							}
							const target = findChapter(params.chapterId)
							if (!target) {
								const msg = `找不到章节「${params.chapterId}」，无法执行拆分。`
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: '找不到指定章节，无法执行拆分。',
								})
							}
							const given = params.newChapterId
							const newChapterId =
								given && ENTITY_ID_RE.test(given) && !findChapter(given)
									? given
									: `${params.chapterId}_split_${Date.now().toString(36)}`

							const loaded = await loadChapterParagraphsFromDisk(
								ctx.project,
								target.volumeId,
								ctx.workId,
								target.chapterId,
							)
							const splitIndex = loaded.paragraphs.findIndex(
								(p) => p.id === params.splitBeforeParagraphId,
							)
							if (splitIndex <= 0 || splitIndex >= loaded.paragraphs.length) {
								const msg = `拆分点段落「${params.splitBeforeParagraphId}」无效：不能在首段之前或末段之后拆分，请指定正文中间的段落。`
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: `拆分点${paragraphDisplayLabel(params.splitBeforeParagraphId)}无效：不能在首段之前或末段之后拆分，请指定正文中间的段落。`,
								})
							}

							const firstHalf = loaded.paragraphs.slice(0, splitIndex)
							const secondHalf = loaded.paragraphs
								.slice(splitIndex)
								.map((item, idx) => ({
									id: makeParagraphId(idx),
									text: item.text,
								}))

							const previousChapterDoc = loaded.chapterDoc
							const targetIndex = allChapters.findIndex(
								(c) => c.chapterId === target.chapterId,
							)
							const createdRecord: ChapterRecord = {
								workId: ctx.workId,
								chapterId: newChapterId,
								volumeId: target.volumeId,
								title: params.newChapterTitle,
								seq: target.seq + 1,
								status: 'pending',
								published: false,
								revision: 1,
								createdAt: Date.now(),
								updatedAt: Date.now(),
							}
							const nextOrdered = [...allChapters]
							nextOrdered.splice(targetIndex + 1, 0, createdRecord)
							const summaryText = `已将章节「${target.title}」在${paragraphDisplayLabel(params.splitBeforeParagraphId)}处拆分为「${target.title}」（${firstHalf.length} 段）与「${params.newChapterTitle}」（${secondHalf.length} 段），原批注已保留在原章节。`
							const { proposal, workRevision } =
								await ctx.project.withFileRollback(signal, async (files) => {
									await files.writeFile(
										projectFiles.chapterText(target.chapterId),
										joinChapterParagraphs(firstHalf),
									)
									await files.writeFile(
										projectFiles.chapterText(newChapterId),
										joinChapterParagraphs(secondHalf),
									)
									await files.writeFile(
										projectFiles.chapterNotes(newChapterId),
										'',
									)
									if (previousChapterDoc) {
										await files.write(
											projectFiles.chapter({
												volumeId: target.volumeId,
												workId: ctx.workId,
												chapterId: target.chapterId,
											}),
											{
												...previousChapterDoc,
												paragraphIds: firstHalf.map((p) => p.id),
											},
										)
										await files.write(
											projectFiles.chapter({
												volumeId: target.volumeId,
												workId: ctx.workId,
												chapterId: newChapterId,
											}),
											{
												formatVersion,
												chapterId: newChapterId,
												title: createdRecord.title,
												sceneIds: [],
												paragraphIds: secondHalf.map((p) => p.id),
												cg: [],
											},
										)
									}
									await updateWorkChapterIdsIfPresent(
										ctx.project,
										target.volumeId,
										ctx.workId,
										(ids) => {
											const idx = ids.indexOf(target.chapterId)
											if (idx === -1) return [...ids, newChapterId]
											const copy = [...ids]
											copy.splice(idx + 1, 0, newChapterId)
											return copy
										},
										signal,
										files,
									)
									return ctx.project.store.runInTransaction(() => {
										signal?.throwIfAborted()
										resequenceChapters(ctx.project, ctx.workId, nextOrdered)
										remapChapters(ctx.project.database, ctx.workId, {
											kind: 'split',
											chapterId: target.chapterId,
											newChapterId,
											offset: splitIndex,
											firstIds: firstHalf.map((p) => p.id),
											secondIds: secondHalf.map((p) => p.id),
										})
										recordOutlineRedirects(
											ctx.project,
											ctx.workId,
											new Map([
												[
													target.chapterId,
													{
														oldLabel: target.title,
														successorIds: [target.chapterId, newChapterId],
													},
												],
											]),
										)
										bumpOutlineRevision(ctx.project, ctx.workId)
										const workRevision = ctx.project.store.bumpWorkRevision(
											ctx.workId,
										)
										const { proposal } = recordExecutedAction(ctx.project, {
											workId: ctx.workId,
											sessionId: ctx.sessionId,
											actionKind: 'source_edit_volumes:split_chapter',
											targetKind: 'work',
											targetId: ctx.workId,
											targetRevision: workRevision,
											title: '拆分章节',
											summary: summaryText,
											change: {
												kind: 'text',
												before: target.title,
												after: `${target.title}、${createdRecord.title}`,
											},
										})
										return { proposal, workRevision }
									})
								})
							return {
								content: [{ type: 'text', text: summaryText }],
								details: {
									ok: true,
									action: params.action,
									proposalId: proposal.proposalId,
									workRevision,
									affectedChapterIds: [target.chapterId, newChapterId],
									summaryText,
								},
							}
						}

						if (params.action === 'merge_chapters') {
							if (!params.primaryChapterId || !params.secondaryChapterId) {
								const msg = '合并章节需要提供保留的主章节与待并入章节。'
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: msg,
								})
							}
							if (params.primaryChapterId === params.secondaryChapterId) {
								const msg = '不能将同一章节与自身合并。'
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: msg,
								})
							}
							const primaryIdx = allChapters.findIndex(
								(c) => c.chapterId === params.primaryChapterId,
							)
							const secondaryIdx = allChapters.findIndex(
								(c) => c.chapterId === params.secondaryChapterId,
							)
							if (primaryIdx === -1 || secondaryIdx === -1) {
								const msg = '找不到指定的待合并章节，请核对章节编号后重试。'
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: msg,
								})
							}
							if (Math.abs(primaryIdx - secondaryIdx) !== 1) {
								const msg = '只能合并相邻的两个章节，请先调整章节顺序后再合并。'
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: msg,
								})
							}

							const primary = allChapters[primaryIdx]
							const secondary = allChapters[secondaryIdx]
							const firstLoaded = await loadChapterParagraphsFromDisk(
								ctx.project,
								primary.volumeId,
								ctx.workId,
								primary.chapterId,
							)
							const secondLoaded = await loadChapterParagraphsFromDisk(
								ctx.project,
								secondary.volumeId,
								ctx.workId,
								secondary.chapterId,
							)
							const primaryNotes =
								(await readOptionalText(
									ctx.project,
									projectFiles.chapterNotes(primary.chapterId),
								)) ?? ''
							const secondaryNotes =
								(await readOptionalText(
									ctx.project,
									projectFiles.chapterNotes(secondary.chapterId),
								)) ?? ''

							const orderedPair =
								primaryIdx < secondaryIdx
									? [...firstLoaded.paragraphs, ...secondLoaded.paragraphs]
									: [...secondLoaded.paragraphs, ...firstLoaded.paragraphs]
							const mergedParagraphs = orderedPair.map((item, idx) => ({
								id: makeParagraphId(idx),
								text: item.text,
							}))
							const mergedTitle = params.mergedTitle ?? primary.title
							const mergedNotes = [
								primaryNotes.trimEnd(),
								secondaryNotes.trim(),
							]
								.filter((part) => part.length > 0)
								.join('\n')
							const mergedNotesBody =
								mergedNotes.length > 0 ? `${mergedNotes}\n` : ''

							const remaining = allChapters
								.filter((c) => c.chapterId !== secondary.chapterId)
								.map((c) =>
									c.chapterId === primary.chapterId
										? { ...c, title: mergedTitle }
										: c,
								)
							const summaryText = `已将「${secondary.title}」并入「${mergedTitle}」，合并后共 ${mergedParagraphs.length} 段。`
							const { proposal, workRevision } =
								await ctx.project.withFileRollback(signal, async (files) => {
									await files.writeFile(
										projectFiles.chapterText(primary.chapterId),
										joinChapterParagraphs(mergedParagraphs),
									)
									await files.writeFile(
										projectFiles.chapterNotes(primary.chapterId),
										mergedNotesBody,
									)
									if (firstLoaded.chapterDoc) {
										await files.write(
											projectFiles.chapter({
												volumeId: primary.volumeId,
												workId: ctx.workId,
												chapterId: primary.chapterId,
											}),
											{
												...firstLoaded.chapterDoc,
												title: mergedTitle,
												paragraphIds: mergedParagraphs.map((p) => p.id),
											},
										)
									}
									await files.removeFile(
										projectFiles.chapterText(secondary.chapterId),
									)
									await files.removeFile(
										projectFiles.chapterNotes(secondary.chapterId),
									)
									if (secondLoaded.chapterDoc) {
										await files.removeFile(
											projectFiles.chapter({
												volumeId: secondary.volumeId,
												workId: ctx.workId,
												chapterId: secondary.chapterId,
											}).path,
										)
									}
									await updateWorkChapterIdsIfPresent(
										ctx.project,
										secondary.volumeId,
										ctx.workId,
										(ids) => ids.filter((id) => id !== secondary.chapterId),
										signal,
										files,
									)
									return ctx.project.store.runInTransaction(() => {
										signal?.throwIfAborted()
										ctx.project.database
											.prepare(
												'DELETE FROM chapter WHERE work_id = ? AND chapter_id = ?',
											)
											.run(ctx.workId, secondary.chapterId)
										resequenceChapters(ctx.project, ctx.workId, remaining)
										remapChapters(ctx.project.database, ctx.workId, {
											kind: 'merge',
											chapterIds:
												primaryIdx < secondaryIdx
													? [primary.chapterId, secondary.chapterId]
													: [secondary.chapterId, primary.chapterId],
											primaryId: primary.chapterId,
											ids: mergedParagraphs.map((p) => p.id),
										})
										recordOutlineRedirects(
											ctx.project,
											ctx.workId,
											new Map(
												[primary, secondary].map((c) => [
													c.chapterId,
													{
														oldLabel: c.title,
														successorIds: [primary.chapterId],
													},
												]),
											),
										)
										bumpOutlineRevision(ctx.project, ctx.workId)
										const workRevision = ctx.project.store.bumpWorkRevision(
											ctx.workId,
										)
										const { proposal } = recordExecutedAction(ctx.project, {
											workId: ctx.workId,
											sessionId: ctx.sessionId,
											actionKind: 'source_edit_volumes:merge_chapters',
											targetKind: 'work',
											targetId: ctx.workId,
											targetRevision: workRevision,
											title: '合并章节',
											summary: summaryText,
											change: {
												kind: 'text',
												before: `${primary.title}、${secondary.title}`,
												after: mergedTitle,
											},
										})
										return { proposal, workRevision }
									})
								})
							return {
								content: [{ type: 'text', text: summaryText }],
								details: {
									ok: true,
									action: params.action,
									proposalId: proposal.proposalId,
									workRevision,
									affectedChapterIds: [primary.chapterId, secondary.chapterId],
									summaryText,
								},
							}
						}

						throw new DomainProjectError('conflict', '无法识别目录操作。')
					},
				)
			} catch (error) {
				const msg = translateSourceError(
					error,
					'调整分卷或章节结构失败，请检查参数后重试。',
				)
				return errorResult(msg, {
					ok: false,
					action: params.action,
					errorMessage: msg,
				})
			}
		},
		present(args, result, context) {
			if (context.status === 'running' && !result) {
				return {
					kind: 'proposal',
					status: 'running',
					title: '调整分卷与分章结构',
					summary: '正在更新章节结构并记录改动前后…',
				}
			}
			const details = result?.details
			if (context.status === 'error' || result?.isError || !details?.ok) {
				return errorCard(
					'分卷分章调整失败',
					details?.errorMessage ??
						`无法完成「${VOLUME_ACTION_LABELS[args.action] ?? '调整结构'}」操作，请核对章节信息。`,
				)
			}
			return {
				cardId: details.proposalId,
				kind: 'proposal',
				status: 'success',
				title: '已调整分卷与分章结构',
				summary: sanitizeCardText(
					details.summaryText ?? '已完成章节结构调整。',
				),
				fields: [
					{
						label: '涉及章节',
						value: sanitizeCardText(
							(args.action === 'exclude_chapters' ||
							args.action === 'skip_chapters'
								? args.chapters?.map((c) => c.title)
								: details.affectedChapterIds?.map((id) =>
										chapterDisplayLabel(ctx.project, ctx.workId, id),
									)
							)?.join('、') || '无',
						),
					},
					...(details.workRevision !== undefined
						? [{ label: '作品版本', value: `v${details.workRevision}` }]
						: []),
				],
			}
		},
	})
	return sourceEditVolumesTool
}
