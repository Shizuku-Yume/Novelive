import { randomUUID } from 'node:crypto'
import { projectFiles } from '@novelive/format/model'
import { parseScript } from '@novelive/format/script'
import type { CommandOutput } from '../../contract'
import { resolveInheritedBible } from '../bible'
import { adaptationChapters, outlineRevision } from '../outline'
import {
	type ChapterRecord,
	chapterResourceLockKey,
	commitDomainWrite,
	type DomainProject,
	DomainProjectError,
	withResourceLock,
} from '../project'
import {
	type ChapterSnapshot,
	nameplateRules,
	normalizeNameplates,
	recordPublication,
	snapshot,
} from '../publication'
import { digest, invalid } from '../rework'
import { prepareSceneReplacement, readChapterScripts } from './store'

type Review = CommandOutput<'editor.checkNameplates'>
type Target = {
	chapter: ChapterRecord
	scenes: { sceneId: string; source: string; previousSource: string }[]
	frozen?: ChapterSnapshot
	script?: string
}

export async function checkNameplates(
	project: DomainProject,
	workId: string,
	impactRef?: string,
) {
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到这部作品。')
	const { volumeId } = work
	const outline = outlineRevision(project, workId)
	// 上级设定可由同系列的其他作品改动，不一定增加本作修订。写事务里以同一份设定索引复核。
	const entries =
		project.database.prepare(`SELECT domain, object_id, max(length(scope)) AS level,
		json_extract(body, '$.name', '$.originalName', '$.aliases', '$.addresses', '$.firstSeenChapter',
			'$.revealedChapter', '$.original', '$.written', '$.category', '$.conflict') AS names
		FROM bible_object WHERE domain IN ('character','glossary') AND scope IN ('',?,?)
		GROUP BY domain,object_id ORDER BY domain,object_id`)
	const volume = `volumes/${volumeId}/`
	const namingRevision = () =>
		digest(entries.all(volume, `${volume}works/${workId}/`))
	const naming = namingRevision()
	const [bible, doc] = await Promise.all([
		resolveInheritedBible(project, { level: 'work', volumeId, workId }),
		project.read(projectFiles.work(volumeId, workId)),
	])
	const customMarks = Object.keys(doc.settings.customMarks)
	const chapters = adaptationChapters(project, workId)
	const { rules, speakerNames } = nameplateRules(project, workId, bible)
	const targets: Target[] = []
	const groups = new Map<string, Review['changes'][number]>()
	// 改写由待选提案持有；放弃提案后留下的勾选草稿不能阻塞整本书。
	const pending =
		project.database.prepare(`SELECT 1 FROM crew_draft WHERE work_id=? AND owner_id=?
		AND kind='script' AND json_type(content,'$.rewrite') IS NULL
		UNION ALL SELECT 1 FROM pending_action WHERE work_id=? AND chapter_id=? AND kind='rewrite'
		AND scene_id IN (SELECT value FROM json_each(?)) LIMIT 1`)
	function blocked(chapterId: string, scenes: Target['scenes']) {
		return (
			scenes.length &&
			pending.get(
				workId,
				chapterId,
				workId,
				chapterId,
				JSON.stringify(scenes.map((s) => s.sceneId)),
			)
		)
	}
	const blockedChapters: number[] = []
	for (const chapter of chapters) {
		if (!rules.size) break
		const { chapterId, seq } = chapter
		const note =
			(version: 'saved' | 'published') =>
			(speakerId: string, from: string, to: string, glossary: boolean) => {
				const key = JSON.stringify([speakerId, from, to])
				let group = groups.get(key)
				if (!group) {
					group = {
						speakerId,
						from,
						to,
						reason: glossary ? 'glossary' : 'character',
						chapters: [],
						saved: 0,
						published: 0,
					}
					groups.set(key, group)
				}
				if (group.chapters.at(-1) !== seq) group.chapters.push(seq)
				group[version]++
			}
		const scenes: Target['scenes'] = []
		const saved = note('saved')
		for (const scene of (await readChapterScripts(project, chapter)).scenes) {
			const source = normalizeNameplates(
				scene.source,
				scene.parsed,
				rules,
				seq,
				saved,
			)
			if (source !== scene.source)
				scenes.push({
					sceneId: scene.sceneId,
					source,
					previousSource: scene.source,
				})
		}
		const frozen = chapter.published
			? snapshot(project.database, workId, chapterId)
			: undefined
		let script: string | undefined
		if (frozen) {
			const before = frozen.scene.script
			const parsed = parseScript(before, {
				customMarks: Object.keys(frozen.scene.customMarks),
			})
			const after = normalizeNameplates(
				before,
				parsed.scenes,
				rules,
				seq,
				note('published'),
			)
			if (before !== after) script = after
		}
		if (!scenes.length && !script) continue
		if (blocked(chapterId, scenes)) blockedChapters.push(seq)
		targets.push({ chapter, scenes, frozen, script })
	}
	const changes = [...groups.values()]
	const revision = digest([
		workId,
		work.revision,
		outline,
		naming,
		changes,
		targets.map(({ chapter, scenes, frozen, script }) => [
			chapter.chapterId,
			chapter.revision,
			frozen?.publication.publicationId,
			scenes,
			script,
		]),
	])
	const review = { impactRef: revision, changes, blockedChapters }
	const updates: CommandOutput<'editor.unifyNameplates'>['updates'] = []
	if (!impactRef) return { review, updates }
	if (impactRef !== revision || blockedChapters.length)
		invalid('剧本或设定已变更，请重新核对名牌。')
	if (!targets.length) return { review, updates }
	const files = new Map<string, string>()
	const plans = targets.map(({ chapter, scenes, frozen, script }) => {
		const replacements = scenes.map((scene) => {
			const replacement = prepareSceneReplacement(project, {
				ref: chapter,
				...scene,
				customMarks,
			})
			files.set(replacement.path, scene.source)
			return replacement
		})
		return () => {
			const { chapterId } = chapter
			let chapterRevision = chapter.revision
			for (const replacement of replacements)
				chapterRevision = replacement.record().revision
			// 已发布的可能是旧稿。只换那一版的名牌，不能把新稿的台词、画面带上线。
			const current = frozen?.publication.chapterRevision === chapter.revision
			let publicationId: string | undefined
			if (frozen && (script || current)) {
				publicationId = randomUUID()
				recordPublication(
					project.database,
					chapter,
					{
						...frozen.publication,
						publicationId,
						chapterRevision: current
							? chapterRevision
							: frozen.publication.chapterRevision,
					},
					{
						...frozen.scene,
						script: script ?? frozen.scene.script,
						speakerNames: speakerNames(chapterId, frozen.scene.speakerNames),
					},
					frozen.assets,
				)
			}
			updates.push({ chapterId, chapterRevision, publicationId })
		}
	})
	const locks = targets.map(({ chapter }) =>
		chapterResourceLockKey(workId, chapter.chapterId),
	)
	await withResourceLock(project, locks, () =>
		commitDomainWrite(project, {
			files,
			precondition() {
				if (
					project.store.getWork(workId)?.revision !== work.revision ||
					outlineRevision(project, workId) !== outline ||
					namingRevision() !== naming
				)
					invalid('作品已变更，请重新核对名牌。')
				const same = project.database.prepare(
					'SELECT 1 FROM chapter WHERE work_id=? AND chapter_id=? AND revision=? AND publication_id IS ? AND participates_in_adaptation=1',
				)
				for (const { chapter, frozen, scenes } of targets) {
					if (
						!same.get(
							workId,
							chapter.chapterId,
							chapter.revision,
							frozen?.publication.publicationId ?? null,
						) ||
						blocked(chapter.chapterId, scenes)
					)
						invalid('剧本已变更，请重新核对名牌。')
				}
			},
			record() {
				for (const apply of plans) apply()
			},
		}),
	)
	return { review, updates }
}
