import { type ChapterRef, projectFiles } from '@novelive/format/model'
import {
	compileEditorScript,
	parseScript,
	withExtraSpeakers,
} from '@novelive/format/script'
import type { DraftRecord } from '../../contract'
import type { Impact } from '../../contract/rework'
import {
	plannedAssetName,
	resolveInheritedAssetRegistry,
	scriptLabeler,
} from '../assets'
import { resolveInheritedBible } from '../bible'
import { adaptationChapters } from '../outline'
import { type DomainProject, validateDomainDocument } from '../project'
import {
	compiledSceneRefs,
	nameplateRules,
	normalizeNameplates,
	replaceSceneRefs,
} from '../publication'
import { digest, invalid } from '../rework'
import { remapChapters } from '../source'
import { editChapterScripts, scriptChange } from './editor'
import { pickedRewrite } from './hunks'
import { readChapterScripts } from './store'

export async function prepareScript(
	p: DomainProject,
	draft: DraftRecord,
	ref: ChapterRef,
	impact: Impact,
) {
	const { workId, volumeId, chapterId } = ref
	const { content, baseRevision } = draft
	const { chapter, chapterRecord, scenes } = await readChapterScripts(p, ref)
	if (!chapterRecord) invalid('章不存在。')
	const { revision } = chapterRecord
	const before = scenes.map((s) => ({ sceneId: s.sceneId, nvs: s.source }))
	const scope = { level: 'work' as const, workId, volumeId }
	const [work, { registry }, bible] = await Promise.all([
		p.read(projectFiles.work(volumeId, workId)),
		resolveInheritedAssetRegistry(p, scope),
		resolveInheritedBible(p, scope),
	])
	const customMarks = Object.keys(work.settings.customMarks)
	const options = {
		assets: registry.entries,
		speakers: Object.keys(
			withExtraSpeakers(
				Object.fromEntries(bible.character.map((c) => [c.id, c.name])),
				scenes.flatMap((s) => s.parsed),
				(id) => plannedAssetName(p, workId, id),
			),
		),
		customMarks,
		paragraphIds: chapter.paragraphIds,
	}
	if ((content.scenes || content.rewrite) && baseRevision !== revision)
		invalid('场次基版已改变，请对照新版重新划分出处。')
	const rewrite = content.rewrite
		? await pickedRewrite(p, workId, chapterId, before, content.rewrite)
		: undefined
	const proposed =
		rewrite?.rows ??
		content.scenes ??
		editChapterScripts(
			before,
			options,
			{
				workId,
				chapterId,
				editorId: draft.draftId,
				edits: content.edits ?? [],
				expectedRevision: String(baseRevision),
			},
			String(revision),
		)
	if (new Set(proposed.map((s) => s.sceneId)).size !== proposed.length)
		invalid('场身份不能重复。')
	const { rules: names } = nameplateRules(p, workId, bible)
	const after = names.size
		? proposed.map((scene, index) => {
				const nvs = normalizeNameplates(
					scene.nvs,
					scenes[index]?.source === scene.nvs
						? scenes[index].parsed
						: parseScript(scene.nvs, { customMarks }).scenes,
					names,
					chapterRecord.seq,
				)
				return nvs === scene.nvs ? scene : { ...scene, nvs }
			})
		: proposed
	const compiled = compileEditorScript(after, options)
	const files = new Map<string, string | null>()
	const sourceIds = compiled.map(({ scene: { source } }, index) => {
		const ids = chapter.paragraphIds.slice(
			chapter.paragraphIds.indexOf(source.from),
			chapter.paragraphIds.indexOf(source.to) + 1,
		)
		if (
			content.scenes &&
			digest(ids) !== digest(content.scenes[index].sourceIds)
		)
			invalid('原段边界与剧本不一致。')
		return ids
	})
	if (content.rewrite) {
		const ids =
			sourceIds[after.findIndex((s) => s.sceneId === content.rewrite?.sceneId)]
		if (!ids || digest(ids) !== digest(content.rewrite.sourceIds))
			invalid('所选改写与原段边界不匹配。')
	}
	const sceneIds = after.map((s) => s.sceneId)
	if (digest(sceneIds) !== digest(chapter.sceneIds)) {
		const file = projectFiles.chapter(ref)
		files.set(
			file.path,
			JSON.stringify(
				validateDomainDocument(file, { ...chapter, sceneIds }),
				null,
				'\t',
			) + '\n',
		)
		impact.diff.push({
			field: 'sceneIds',
			before: chapter.sceneIds.join(','),
			after: sceneIds.join(','),
		})
	}
	const next = new Map(after.map((s) => [s.sceneId, s.nvs]))
	const prior = new Map(before.map((s) => [s.sceneId, s.nvs]))
	for (const id of new Set([...prior.keys(), ...next.keys()])) {
		const prev = prior.get(id),
			nvs = next.get(id)
		if (prev === nvs) continue
		files.set(projectFiles.scene(ref, id), nvs ?? null)
		const change = scriptChange(prev ?? '', nvs ?? '', 'preview')
		impact.diff.push({ field: id, before: change.before, after: change.after })
		impact.sceneIds.push(id)
	}
	if (files.size)
		impact.targets.push({
			originalId: chapterId,
			actualId: chapterId,
			status: chapterRecord.status,
			inputRef: {
				chapterId,
				inputChapterRevision: revision,
				upstreamResultRefs: [],
			},
			steps: content.edits?.every((e) => e.edit.kind === 'text')
				? []
				: ['chapter_direct', 'chapter_paint'],
		})
	if (rewrite && files.size) files.set(rewrite.path, null)
	return {
		files,
		record() {
			rewrite?.consume()
			if (p.store.getChapter(workId, chapterId)?.revision !== revision)
				invalid('章已更新，请重看差异。')
			const nextRevision = p.store.bumpChapterRevision(workId, chapterId)
			p.database
				.prepare(
					'DELETE FROM chapter_asset_ref WHERE work_id=? AND chapter_id=?',
				)
				.run(workId, chapterId)
			p.database
				.prepare('DELETE FROM scene_source WHERE work_id=? AND chapter_id=?')
				.run(workId, chapterId)
			remapChapters(p.database, workId)
			const source = p.database.prepare(
				'INSERT INTO scene_source(work_id,chapter_id,scene_id,anchor_id) SELECT work_id,chapter_id,?,anchor_id FROM source_location WHERE work_id=? AND chapter_id=? AND paragraph_id=?',
			)
			for (const [index, id] of sceneIds.entries()) {
				replaceSceneRefs(
					p.database,
					ref,
					nextRevision,
					id,
					compiledSceneRefs(compiled[index], id),
				)
				for (const paragraph of sourceIds[index])
					if (!source.run(id, workId, chapterId, paragraph).changes)
						invalid('原段已经移动，请重看出处。')
			}
			const label = scriptLabeler(p, workId)
			const changes = impact.diff.map((item) =>
				item.field === 'sceneIds'
					? item
					: scriptChange(item.before, item.after, label),
			)
			const left = changes.map((d) => d.before).join('\n'),
				right = changes.map((d) => d.after).join('\n')
			const { sessionId, entryId } = p.store.sessions.recordChange({
				workId,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: chapterId,
				title: '正式应用剧本',
				summary: chapter.title,
				change: { kind: 'text', before: left, after: right },
			})
			let ruleId: string | undefined
			if (
				adaptationChapters(p, workId)[0]?.chapterId === chapterId &&
				left !== right
			) {
				ruleId = digest([workId, chapterId, draft.draftId, left, right])
				p.store.addRoleRule({
					workId,
					role: 'writer',
					ruleId,
					firstChapterEdit: {
						chapterId,
						revision: nextRevision,
						sessionId,
						entryId,
					},
					text:
						'首章创作者修订示例：将「' +
						left +
						'」调整为「' +
						right +
						'」。后续同类段落沿用改后写法。',
				})
			}
			return { revision: nextRevision, ruleId }
		},
	}
}
