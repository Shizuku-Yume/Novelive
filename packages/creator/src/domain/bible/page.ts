import type { SQLInputValue } from 'node:sqlite'
import { type AssetRegistry, formatVersion } from '@novelive/format/model'
import type { BibleAssetsListOutput } from '../../contract/assets'
import type { CommandInput } from '../../contract/commands'
import {
	type DomainProject,
	DomainProjectError,
	privateSample,
} from '../project'
import type { BibleCollectionName, ResolvedBible } from './resolve'

type List = CommandInput<'bibleAssets.list'>
type Row = { domain: string; id: string; body: string; scope: string }
const invalid = () =>
	new DomainProjectError(
		'invalid_document',
		'请选择本作品中的卷、章节或翻页位置。',
	)
function location(
	project: DomainProject,
	workId: string,
	volumeId?: string,
	throughChapterId?: string,
) {
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到作品。')
	const volume = volumeId ?? work.volumeId
	if (
		volume !== work.volumeId &&
		!project.database
			.prepare('SELECT 1 FROM chapter WHERE work_id=? AND volume_id=?')
			.get(workId, volume)
	)
		throw invalid()
	const chapter = throughChapterId
		? project.store.getChapter(workId, throughChapterId)
		: undefined
	if (throughChapterId && chapter?.volumeId !== volume) throw invalid()
	return {
		work,
		volume,
		cutoff: chapter?.seq,
		scopes: ['', `volumes/${volume}/`, `volumes/${volume}/works/${workId}/`],
	}
}
function visibleFields(
	project: DomainProject,
	workId: string,
	body: string,
	cutoff?: number,
) {
	const entry = JSON.parse(body) as Record<string, unknown>
	if (!cutoff) return entry
	const visible = (id: unknown) =>
		typeof id === 'string' &&
		(project.store.getChapter(workId, id)?.seq ?? Infinity) <= cutoff
	for (const key of ['knows', 'changes', 'evidence', 'costumes']) {
		const rows = entry[key]
		if (Array.isArray(rows))
			entry[key] = rows.filter((row) =>
				key === 'costumes'
					? !row.fromChapter || visible(row.fromChapter)
					: visible(row.chapterId),
			)
	}
	if (entry.resolvedChapter && !visible(entry.resolvedChapter))
		delete entry.resolvedChapter
	return entry
}
function scopeName(scope: string) {
	return scope === '' ? 'series' : scope.includes('/works/') ? 'work' : 'volume'
}
export function biblePage(project: DomainProject, input: List) {
	const { workId, filter, domain, objectId, query, limit = 40, cursor } = input
	const { work, volume, cutoff, scopes } = location(
		project,
		workId,
		input.volumeId,
		input.throughChapterId,
	)
	const db = project.database
	const where = [
		'o.scope IN (?,?,?)',
		"o.domain!='asset-registry'",
		`NOT EXISTS (SELECT 1 FROM bible_object b WHERE b.domain=o.domain AND b.object_id=o.object_id AND b.scope IN (?,?,?) AND length(b.scope)>length(o.scope))`,
	]
	const values: SQLInputValue[] = [...scopes, ...scopes]
	const art = ['work_id=?'],
		params: SQLInputValue[] = [workId]
	if (filter && filter !== 'all') {
		where.push('0')
		art.push('status=?')
		params.push(filter)
	}
	if (domain && domain !== 'all') {
		if (domain === 'world') {
			where.push(
				"o.domain IN ('timeline','foreshadowing','glossary','relation','location')",
			)
			art.push('0')
		} else if (domain === 'conflict') {
			where.push("length(json_extract(body,'$.conflict'))>0")
			art.push('0')
		} else if (domain === 'assets') where.push('0')
		else {
			where.push('o.domain=?')
			values.push(domain)
			art.push('kind=?')
			params.push(domain)
		}
	}
	if (cutoff) {
		for (const field of [
			'firstSeenChapter',
			'revealedChapter',
			'chapterId',
			'plantedChapter',
		]) {
			where.push(
				`(json_extract(body,'$.${field}') IS NULL OR EXISTS(SELECT 1 FROM chapter c WHERE c.work_id=? AND c.chapter_id=json_extract(body,'$.${field}') AND c.seq<=?))`,
			)
			values.push(workId, cutoff)
		}
		art.push(
			`EXISTS (SELECT 1 FROM chapter_asset_ref u JOIN chapter c ON u.work_id=c.work_id AND u.chapter_id=c.chapter_id WHERE u.work_id=a.work_id AND u.asset_id=a.asset_id AND c.seq<=?)`,
		)
		params.push(cutoff)
	}
	if (objectId) {
		where.push('o.object_id=?')
		values.push(objectId)
		art.push('asset_id=?')
		params.push(objectId)
	}
	if (query?.trim()) {
		const q = query.trim()
		where.push(
			`instr(lower(o.object_id || ' ' || json_array(json_extract(body,'$.name'),json_extract(body,'$.originalName'),json_extract(body,'$.aliases'),json_extract(body,'$.original'),json_extract(body,'$.written'),json_extract(body,'$.event'),json_extract(body,'$.description'))),lower(?))>0`,
		)
		values.push(q)
		art.push(`instr(lower(asset_id || ' ' || metadata_json),lower(?))>0`)
		params.push(q)
	}
	if (cursor) {
		const sep = cursor.indexOf(':')
		if (sep < 1 || !cursor.slice(sep + 1)) throw invalid()
		const from = [cursor.slice(0, sep), cursor.slice(sep + 1)]
		where.push('(o.domain,o.object_id)>(?,?)')
		values.push(...from)
		art.push("('asset',a.asset_id)>(?,?)")
		params.push(...from)
	}
	const page = db
		.prepare(`SELECT o.domain,o.object_id id,o.body,o.scope FROM bible_object o WHERE ${where.join(' AND ')}
 UNION ALL SELECT 'asset',a.asset_id,'','' FROM asset a WHERE ${art.join(' AND ')}
 ORDER BY 1,2 LIMIT ?`)
		.all(...values, ...params, limit + 1) as unknown as Row[]
	const more = page.length > limit
	if (more) page.pop()
	const last = page[limit - 1]
	const resolved: ResolvedBible = {
		character: [],
		location: [],
		relation: [],
		timeline: [],
		foreshadowing: [],
		style: [],
		glossary: [],
		provenance: {
			character: {},
			location: {},
			relation: {},
			timeline: {},
			foreshadowing: {},
			style: {},
			glossary: {},
		},
	}
	const registry: AssetRegistry = { formatVersion, entries: [] }
	const registryProvenance: BibleAssetsListOutput['registryProvenance'] = {}
	const assets = []
	const artIds = page
		.filter((row) => row.domain === 'asset')
		.map((row) => row.id)
	for (const asset of project.store.listAssets(workId, { assetIds: artIds })) {
		const { assetId } = asset
		const reg = db
			.prepare(
				"SELECT body,scope FROM bible_object WHERE scope IN (?,?,?) AND domain='asset-registry' AND object_id=? ORDER BY length(scope) DESC LIMIT 1",
			)
			.get(...scopes, assetId)
		if (reg) {
			registry.entries.push(JSON.parse(String(reg.body)))
			registryProvenance[assetId] = scopeName(String(reg.scope))
		}
		const pendingCount = Number(
			project.database
				.prepare(`SELECT count(*) n FROM asset_candidate c JOIN asset_candidate_target t USING(work_id,asset_id,group_id)
					WHERE c.work_id=? AND c.asset_id=? AND t.decision='pending' AND c.state='pending' AND NOT ${privateSample}`)
				.get(workId, assetId)?.n,
		)
		assets.push({ asset, pendingCount })
	}
	for (const row of page.filter((entry) => entry.domain !== 'asset')) {
		const key = row.domain as BibleCollectionName
		const body = visibleFields(project, workId, row.body, cutoff)
		;(resolved[key] as Array<Record<string, unknown>>).push(body)
		resolved.provenance[key][row.id] = scopeName(row.scope)
	}
	return {
		work,
		volume,
		resolved,
		registry,
		registryProvenance,
		assets,
		nextCursor: more ? `${last.domain}:${last.id}` : null,
	}
}
export function assetUses(
	project: DomainProject,
	workId: string,
	assetId: string,
	throughChapterId?: string,
) {
	const cutoff = throughChapterId
		? project.store.getChapter(workId, throughChapterId)?.seq
		: undefined
	if (throughChapterId && !cutoff) throw invalid()
	return project.database
		.prepare(`SELECT u.chapter_id chapterId,u.scene_id sceneId,u.usage,u.chapter_revision chapterRevision
 FROM chapter_asset_ref u JOIN chapter c ON u.work_id=c.work_id AND u.chapter_id=c.chapter_id
 WHERE u.work_id=? AND u.asset_id=? AND c.seq<=? ORDER BY c.seq,u.scene_id,u.usage`)
		.all(workId, assetId, cutoff ?? Number.MAX_SAFE_INTEGER) as unknown as {
		chapterId: string
		sceneId: string
		usage: string
		chapterRevision: number
	}[]
}
export function relatedPeople(project: DomainProject, input: List, id: string) {
	const { workId } = input
	const { scopes, cutoff } = location(
		project,
		workId,
		input.volumeId,
		input.throughChapterId,
	)
	const rows = project.database
		.prepare(`SELECT body FROM bible_object o WHERE domain='relation' AND scope IN (?,?,?) AND
 (json_extract(body,'$.from')=? OR json_extract(body,'$.to')=?) AND NOT EXISTS (SELECT 1 FROM bible_object b WHERE b.domain=o.domain AND b.object_id=o.object_id AND b.scope IN (?,?,?) AND length(b.scope)>length(o.scope))
 ORDER BY object_id`)
		.all(...scopes, id, id, ...scopes)
	return rows.flatMap((row) => {
		const r = visibleFields(
			project,
			workId,
			String(row.body),
			cutoff,
		) as ResolvedBible['relation'][number]
		if (
			cutoff &&
			[r.firstSeenChapter, r.revealedChapter].some(
				(ch) =>
					ch &&
					(project.store.getChapter(workId, ch)?.seq ?? Infinity) > cutoff,
			)
		)
			return []
		return [r]
	})
}
