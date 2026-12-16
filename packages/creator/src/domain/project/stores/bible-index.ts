import type { DatabaseSync } from 'node:sqlite'

// 设定仍由工程文档持有；仅在写入（含删除和回滚）时更新对应文件的查阅索引。
const pathPattern =
	/^((?:volumes\/[^/]+\/(?:works\/[^/]+\/)?)?)(?:bible\/(characters|locations)\/[a-z0-9_-]+|bible\/(relations|timeline|foreshadowing|style)|(glossary)|assets\/(asset-registry))\.json$/u
export function indexBibleDocument(
	db: DatabaseSync,
	path: string,
	content: string | Uint8Array | null,
) {
	const parts = pathPattern.exec(path)
	if (!parts) return
	const scope = parts[1]
	const kind = parts[2] ?? parts[3] ?? parts[4] ?? parts[5]
	const domain = kind.endsWith('s') ? kind.slice(0, -1) : kind
	db.prepare('DELETE FROM bible_object WHERE path=?').run(path)
	if (content === null) return
	const json =
		typeof content === 'string'
			? content
			: Buffer.from(content).toString('utf8')
	db.prepare(`INSERT INTO bible_object(scope,domain,object_id,path,body)
 SELECT ?,?,json_extract(value,'$.id'),?,value FROM json_each(?,'$.entries') WHERE type='object' AND json_type(value,'$.id')='text'
 ON CONFLICT(scope,domain,object_id) DO UPDATE SET path=excluded.path,body=excluded.body`).run(
		scope,
		domain,
		path,
		json,
	)
}
