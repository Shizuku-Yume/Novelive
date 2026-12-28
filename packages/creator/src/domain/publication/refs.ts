import type { DatabaseSync } from 'node:sqlite'
import type { ChapterRef } from '@novelive/format/model'
import type { CompiledScene, Scene } from '@novelive/format/script'
export type Use = {
	assetId: string
	sceneId: string
	usage: string
	required: boolean
}

export function compiledSceneRefs(
	scene: CompiledScene,
	sceneId: string,
): Use[] {
	return scene.beats.flatMap((beat) =>
		beat.actions.flatMap((action) =>
			action.assets.map(({ id }) => ({
				assetId: id,
				sceneId,
				usage: action.name,
				required: action.name !== 'fg',
			})),
		),
	)
}

export function sceneRefs(scene: Scene, sceneId: string): Use[] {
	return scene.lines.flatMap((line) => {
		if (
			line.type !== 'action' ||
			typeof line.args.asset !== 'string' ||
			line.args.asset === 'none'
		)
			return []
		return [
			{
				assetId: line.args.asset,
				sceneId,
				usage: line.name,
				required: line.name !== 'fg',
			},
		]
	})
}

export function advanceSceneRefs(
	db: DatabaseSync,
	{ workId, chapterId }: ChapterRef,
	revision: number,
) {
	db.prepare(
		'UPDATE chapter_asset_ref SET chapter_revision=? WHERE work_id=? AND chapter_id=? AND chapter_revision<>?',
	).run(revision, workId, chapterId, revision)
}

// 同一章只保留当前正式演出的引用；旧发布使用自己冻结的引用。
export function replaceSceneRefs(
	db: DatabaseSync,
	ref: ChapterRef,
	revision: number,
	sceneId: string,
	refs: Use[],
) {
	const { workId, chapterId } = ref
	db.prepare(
		'DELETE FROM chapter_asset_ref WHERE work_id=? AND chapter_id=? AND scene_id=?',
	).run(workId, chapterId, sceneId)
	advanceSceneRefs(db, ref, revision)
	const put =
		db.prepare(`INSERT INTO chapter_asset_ref(work_id,chapter_id,chapter_revision,scene_id,asset_id,required_ref,usage)
 VALUES(?,?,?,?,?,?,?) ON CONFLICT(work_id,chapter_id,scene_id,asset_id,usage) DO UPDATE SET required_ref=excluded.required_ref`)
	for (const use of refs)
		put.run(
			workId,
			chapterId,
			revision,
			sceneId,
			use.assetId,
			Number(use.required),
			use.usage,
		)
}
export function referencedChapters(
	db: DatabaseSync,
	workId: string,
	assetId: string,
) {
	return db
		.prepare(
			'SELECT DISTINCT chapter_id FROM chapter_asset_ref WHERE work_id=? AND asset_id=? ORDER BY chapter_id',
		)
		.all(workId, assetId)
		.map((row) => String(row.chapter_id))
}
