import { randomBytes } from 'node:crypto'
import {
	type AssetRegistry,
	formatVersion,
	projectFiles,
} from '@novelive/format/model'
import { compileEditorScript } from '@novelive/format/script'
import { activeAssetPath, contentRefForBytes } from '../assets'
import { putDraft } from '../drafts'
import { type DomainProject, DomainProjectError } from '../project'
import { publishChapter } from '../publication'
import type { Excerpt } from './excerpt'

export { excerpt } from './excerpt'

/** 新原文和剧本共用相同的逐句出处，不把选段再交给章节识别或模型。 */
export function sideSource({ preview }: Excerpt, title: string) {
	const paragraphs = preview.lines.map(({ name, text }, index) => ({
		id: `p${String(index + 1).padStart(4, '0')}`,
		text: name ? `${name}：${text}` : text,
	}))
	const chapter = { chapterId: 'ch0001', title, line: 1, paragraphs, notes: [] }
	return {
		sourcePath: 'story.txt',
		format: 'txt' as const,
		bytes: Buffer.from(paragraphs.map((p) => p.text).join('\n\n')),
		structure: {
			volumes: [{ volumeId: 'v01', title, chapters: [chapter] }],
			findings: [],
		},
		findings: [],
	}
}

export async function writeSideDraft(
	project: DomainProject,
	workId: string,
	excerpt: Excerpt,
) {
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到番外。')
	const { volumeId } = work
	const scope = { level: 'work' as const, workId, volumeId }
	const { chapterIds } = await project.read(projectFiles.work(volumeId, workId))
	const chapterId = chapterIds[0]
	const row = project.store.getChapter(workId, chapterId)
	if (!row) throw new DomainProjectError('not_found', '找不到番外章节。')
	const { paragraphIds: sourceIds, title } = await project.read(
		projectFiles.chapter(row),
	)
	const people = new Map<string, string>()
	const {
		preview: { lines, images },
		copies,
	} = excerpt
	const entries: AssetRegistry['entries'] = []
	const script = [
		`scene ${title}`,
		`source ${sourceIds[0]}-${sourceIds.at(-1)}`,
		'',
	]
	let portrait = '',
		background = '',
		cg = ''
	const saved = new Map<number, string>()
	for (const [index, line] of lines.entries()) {
		let speaker = ''
		if (line.name) {
			speaker = people.get(line.name) ?? `person${people.size + 1}`
			if (!people.has(line.name)) {
				people.set(line.name, speaker)
				await project.write(projectFiles.character(scope, speaker), {
					formatVersion,
					entries: [
						{ id: speaker, name: line.name, aliases: [], status: 'confirmed' },
					],
				})
			}
		}
		let nextPortrait = '',
			nextBackground = '',
			nextCg = ''
		for (const n of line.images) {
			const data = copies.get(n)
			if (!data) continue
			const { kind } = images[n]
			let id = saved.get(n)
			if (!id) {
				const k = saved.size + 1
				id =
					kind === 'cg'
						? `cg-image${k}`
						: kind === 'background'
							? `place${k}/default`
							: `${speaker}/default/face${k}`
				const path = activeAssetPath(volumeId, workId, id)
				const type =
					kind === 'cg'
						? 'cg'
						: kind === 'background'
							? 'location'
							: 'character'
				await project.writeFile(path, data)
				project.store.upsertAsset({
					workId,
					assetId: id,
					kind: type,
					scopeLevel: 'work',
					scopeId: workId,
					filePath: path,
					status: 'drawn',
					currentContent: contentRefForBytes(path, data),
				})
				entries.push({ id, path, type, status: 'drawn', aliases: [] })
				saved.set(n, id)
			}
			if (kind === 'cg') nextCg = id
			else if (kind === 'portrait') nextPortrait = id
			else nextBackground = id
		}
		if (cg && cg !== nextCg) script.push('@cg none')
		if (portrait && portrait !== nextPortrait)
			script.push(`@hide ${portrait.split('/')[0]}`)
		if (nextBackground && background !== nextBackground)
			script.push(`@bg ${nextBackground}`)
		if (nextPortrait && portrait !== nextPortrait)
			script.push(`@show ${nextPortrait} center`)
		if (nextCg && nextCg !== cg) script.push(`@cg ${nextCg}`)
		portrait = nextPortrait
		background = nextBackground
		cg = nextCg
		// 姓名只进设定，不拼进指令；末尾 cont 是 NVS 续写标记，用零宽连接符保留字面显示。
		const text = line.text
			.replaceAll('{', '{{')
			.replace(/(?:^|\s)cont$/u, '$&\u2060')
		script.push(
			`${speaker}${line.inner ? ' (inner)' : ''}: ${text} #${index.toString(16).padStart(4, '0')}`,
		)
	}
	if (entries.length)
		await project.write(projectFiles.assetRegistry(scope), {
			formatVersion,
			entries,
		})
	const scenes = [
		{
			sceneId: randomBytes(4).toString('hex'),
			sourceIds,
			nvs: `${script.join('\n')}\n`,
		},
	]
	compileEditorScript(scenes, {
		paragraphIds: sourceIds,
		assets: entries,
		speakers: [...people.values()],
		customMarks: [],
	})
	putDraft(project, {
		kind: 'script',
		workId,
		ownerId: chapterId,
		baseRevision: row.revision,
		content: { scenes },
	})
	// 导入记录只标记新工程自身，不保留原作、走法或段号。
	const report = await project.read(projectFiles.importReport)
	const stamped = { ...report, sideStory: { workId, chapterId } }
	await project.write(projectFiles.importReport, stamped)
	return { workId, chapterId }
}

type Chapter = { workId: string; chapterId: string }
export async function sideStatus(
	project: DomainProject,
	{ workId, chapterId }: Chapter,
) {
	const chapter = project.store.getChapter(workId, chapterId)
	const report = await project.readOptional(projectFiles.importReport)
	const origin = (report as { sideStory?: Chapter } | undefined)?.sideStory
	return {
		eligible:
			!!chapter &&
			!chapter.published &&
			origin?.workId === workId &&
			origin.chapterId === chapterId,
		revision: chapter?.revision ?? 0,
	}
}

export async function publishSideStory(
	project: DomainProject,
	input: Chapter & { revision: number },
	signal: AbortSignal,
) {
	const status = await sideStatus(project, input)
	const chapter = project.store.getChapter(input.workId, input.chapterId)
	if (
		!status.eligible ||
		!chapter ||
		status.revision !== input.revision ||
		project.database
			.prepare(
				"SELECT 1 FROM crew_draft WHERE work_id=? AND owner_id=? AND kind='script'",
			)
			.get(input.workId, input.chapterId)
	)
		throw new DomainProjectError('conflict', '请先应用番外草稿。')
	const result = await publishChapter(
		project,
		chapter,
		'production',
		input.revision,
		signal,
	)
	if (!result.changed)
		throw new DomainProjectError(
			'conflict',
			result.problem ?? '番外尚未准备好。',
		)
	return result.publication
}
