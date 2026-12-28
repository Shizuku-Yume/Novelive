import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { assertRealpathContained } from '../../containment'
import type { CommandInput } from '../../contract'
import { DomainProject, DomainProjectError } from '../../domain/project'
import {
	excerpt,
	publishSideStory,
	sideSource,
	sideStatus,
	writeSideDraft,
} from '../../domain/side-story'
import { StoryShelf } from '../../domain/story'
import { importFileProject, writeWizardState } from '../../import'
import type { CapabilityHandlerModule, CrewHandlerContext } from './types'

export const sideStoryHandlerModule: CapabilityHandlerModule<CrewHandlerContext> =
	{
		capability: 'side-story',
		register(registry, ctx) {
			async function read(
				input: CommandInput<'story.sidePreview'>,
				approved?: CommandInput<'story.sideCreate'>,
			) {
				const { workId, version } = input
				const installed =
					version === undefined
						? undefined
						: await ctx.deps.openInstalled?.(workId, version)
				using mounted = installed?.project
				const project =
					version === undefined ? await ctx.openProjectForWork(workId) : mounted
				if (!project) throw new DomainProjectError('not_found', '找不到作品。')
				if (approved) {
					// 这里要的是常规包含检查的反面；即使经过软链接，也不能把番外建在原工程里。
					const outside = new Error('outside')
					const inside = await assertRealpathContained(
						project.root,
						approved.folder,
						approved.folder,
						() => outside,
					).then(
						() => true,
						(error: unknown) => {
							if (error !== outside) throw error
							return false
						},
					)
					if (inside)
						throw new DomainProjectError(
							'path_escape',
							'请选择原作品以外的文件夹。',
						)
				}
				return excerpt(
					project,
					new StoryShelf(installed?.dataDir ?? project.root, workId),
					input,
					approved,
				)
			}
			registry.register('story.sidePreview', (input) =>
				ctx.runWrapped(async () => (await read(input)).preview),
			)
			registry.register('story.sideCreate', (input, signal) =>
				ctx.runWrapped(async () => {
					const bind = ctx.deps.onWorkRenamed
					const title = input.title.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
					if (!bind || !title || !isAbsolute(input.folder))
						throw new DomainProjectError(
							'invalid_document',
							'请填写番外名和保存位置。',
						)
					const part = await read(input, input)
					const source = sideSource(part, title)
					let chapter: { workId: string; chapterId: string } | undefined
					// 在导入回调内完成草稿，写入失败由导入流程整体回滚；绑定之后不再取消。
					await importFileProject(
						{
							folder: input.folder,
							title,
							seriesId: randomUUID(),
							language: input.language,
							sourcePath: source.sourcePath,
							parsedSources: [source],
						},
						async ([workId], dir) => {
							using project = await DomainProject.open(dir)
							chapter = await writeSideDraft(project, workId, part)
							await writeWizardState(dir, { reviewed: true })
							signal.throwIfAborted()
							await bind(workId, dir, title)
						},
					)
					if (!chapter)
						throw new DomainProjectError('invalid_document', '无法创建番外。')
					return chapter
				}),
			)
			registry.register('story.sideStatus', (input) =>
				ctx.runWrapped(async () =>
					sideStatus(await ctx.openProjectForWork(input.workId), input),
				),
			)
			registry.register('story.sidePublish', (input, signal) =>
				ctx.runWrapped(async () => {
					const { workId, chapterId } = input
					const { chapterRevision, publicationId } = await publishSideStory(
						await ctx.openProjectForWork(workId),
						input,
						signal,
					)
					ctx.publishWorkEvent(workId, {
						type: 'chapter.changed',
						payload: {
							workId,
							chapterId,
							chapterRevision,
							publicationId,
							revision: String(chapterRevision),
							reason: 'republish',
						},
					})
					return {}
				}),
			)
		},
	}
