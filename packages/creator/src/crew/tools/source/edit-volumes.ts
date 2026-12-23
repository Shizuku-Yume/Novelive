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
	volumeDisplayLabel,
} from '../../../domain/assets'
import { currentGate } from '../../../domain/gates'
import {
	bumpOutlineRevision,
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

						if (params.action === 'move_chapter') {
							if (!params.chapterId || !params.targetVolumeId) {
								const msg = '移动章节需要提供章节与目标分卷。'
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: msg,
								})
							}
							if (!ENTITY_ID_RE.test(params.targetVolumeId)) {
								const msg =
									'目标卷编号格式不合法，请使用小写字母、数字、下划线或连字符。'
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: msg,
								})
							}
							const target = findChapter(params.chapterId)
							if (!target) {
								const msg = `找不到章节「${params.chapterId}」，无法移动。`
								return errorResult(msg, {
									ok: false,
									action: params.action,
									errorMessage: '找不到指定章节，无法移动。',
								})
							}
							const { targetVolumeId } = params
							const previousVolumeId = target.volumeId

							const remaining = allChapters.filter(
								(c) => c.chapterId !== target.chapterId,
							)
							const insertAt =
								params.targetSeq !== undefined
									? Math.min(
											Math.max(0, params.targetSeq - 1),
											remaining.length,
										)
									: allChapters.indexOf(target)
							const updatedTarget: ChapterRecord = {
								...target,
								volumeId: targetVolumeId,
							}
							const nextOrdered = [...remaining]
							nextOrdered.splice(
								Math.min(insertAt, remaining.length),
								0,
								updatedTarget,
							)
							const summaryText = `已将章节「${target.title}」移动至${volumeDisplayLabel(targetVolumeId)}。`
							const { proposal, workRevision } =
								await ctx.project.withFileRollback(signal, async (files) => {
									if (previousVolumeId !== targetVolumeId) {
										const oldDoc = await ctx.project.readOptional(
											projectFiles.chapter({
												volumeId: previousVolumeId,
												workId: ctx.workId,
												chapterId: target.chapterId,
											}),
										)
										if (oldDoc) {
											await files.write(
												projectFiles.chapter({
													volumeId: targetVolumeId,
													workId: ctx.workId,
													chapterId: target.chapterId,
												}),
												oldDoc,
											)
											for (const sceneId of oldDoc.sceneIds) {
												const oldScenePath = projectFiles.scene(
													{
														volumeId: previousVolumeId,
														workId: ctx.workId,
														chapterId: target.chapterId,
													},
													sceneId,
												)
												const sceneText = await readOptionalText(
													ctx.project,
													oldScenePath,
												)
												if (sceneText !== undefined) {
													await files.writeFile(
														projectFiles.scene(
															{
																volumeId: targetVolumeId,
																workId: ctx.workId,
																chapterId: target.chapterId,
															},
															sceneId,
														),
														sceneText,
													)
													await files.removeFile(oldScenePath)
												}
											}
											await files.removeFile(
												projectFiles.chapter({
													volumeId: previousVolumeId,
													workId: ctx.workId,
													chapterId: target.chapterId,
												}).path,
											)
										}
										await updateWorkChapterIdsIfPresent(
											ctx.project,
											previousVolumeId,
											ctx.workId,
											(ids) => ids.filter((id) => id !== target.chapterId),
											signal,
											files,
										)
										await updateWorkChapterIdsIfPresent(
											ctx.project,
											targetVolumeId,
											ctx.workId,
											(ids) =>
												ids.includes(target.chapterId)
													? [...ids]
													: [...ids, target.chapterId],
											signal,
											files,
										)
									}
									return ctx.project.store.runInTransaction(() => {
										signal?.throwIfAborted()
										resequenceChapters(ctx.project, ctx.workId, nextOrdered)
										remapChapters(ctx.project.database, ctx.workId)
										bumpOutlineRevision(ctx.project, ctx.workId)
										const workRevision = ctx.project.store.bumpWorkRevision(
											ctx.workId,
										)
										const { proposal } = recordExecutedAction(ctx.project, {
											workId: ctx.workId,
											sessionId: ctx.sessionId,
											actionKind: 'source_edit_volumes:move_chapter',
											targetKind: 'work',
											targetId: ctx.workId,
											targetRevision: workRevision,
											title: '移动章节位置',
											summary: summaryText,
											change: {
												kind: 'text',
												before:
													volumeDisplayLabel(previousVolumeId) +
													' · ' +
													target.seq,
												after:
													volumeDisplayLabel(targetVolumeId) +
													' · ' +
													(insertAt + 1),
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

						// reorder_chapters
						const chapterOrder = params.chapterOrder
						if (!chapterOrder || chapterOrder.length === 0) {
							const msg = '重排章节顺序需要提供完整的章节列表。'
							return errorResult(msg, {
								ok: false,
								action: params.action,
								errorMessage: msg,
							})
						}
						const uniqueIds = new Set(chapterOrder)
						if (
							uniqueIds.size !== allChapters.length ||
							allChapters.some((c) => !uniqueIds.has(c.chapterId))
						) {
							const msg =
								'章节排序列表必须完整包含当前作品的全部章节，且不能重复或遗漏。'
							return errorResult(msg, {
								ok: false,
								action: params.action,
								errorMessage: msg,
							})
						}
						const byId = new Map(allChapters.map((c) => [c.chapterId, c]))
						const nextOrdered = chapterOrder
							.map((id) => byId.get(id))
							.filter((item): item is ChapterRecord => item !== undefined)
						signal?.throwIfAborted()
						const summaryText = `已完成全书 ${nextOrdered.length} 个章节的顺序重排。`

						const { proposal, workRevision } =
							await ctx.project.withFileRollback(signal, async (files) => {
								await updateWorkChapterIdsIfPresent(
									ctx.project,
									ctx.volumeId,
									ctx.workId,
									(ids) => {
										const inVolume = new Set(ids)
										const orderedInVolume = chapterOrder.filter((id) =>
											inVolume.has(id),
										)
										return orderedInVolume.length === ids.length
											? orderedInVolume
											: [...ids]
									},
									signal,
									files,
								)

								return ctx.project.store.runInTransaction(() => {
									resequenceChapters(
										ctx.project,
										ctx.workId,
										nextOrdered,
										signal,
									)

									remapChapters(ctx.project.database, ctx.workId)
									bumpOutlineRevision(ctx.project, ctx.workId)
									const workRevision = ctx.project.store.bumpWorkRevision(
										ctx.workId,
									)
									const { proposal } = recordExecutedAction(ctx.project, {
										workId: ctx.workId,
										sessionId: ctx.sessionId,
										actionKind: 'source_edit_volumes:reorder_chapters',
										targetKind: 'work',
										targetId: ctx.workId,
										targetRevision: workRevision,
										title: '重排章节顺序',
										summary: summaryText,
										change: {
											kind: 'text',
											before: allChapters.map((c) => c.title).join('、'),
											after: nextOrdered.map((c) => c.title).join('、'),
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
								affectedChapterIds: chapterOrder,
								summaryText,
							},
						}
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
