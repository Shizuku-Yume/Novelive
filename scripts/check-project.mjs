import {
	closeSync,
	copyFileSync,
	lstatSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readSync,
	realpathSync,
	rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { isDeepStrictEqual } from 'node:util'

const usage = `用法：node scripts/check-project.mjs <工程目录>
请先关闭工程。只读核对目录和数据库，并列出系列与本作设定中需要人工核对的重合字段。
不恢复、不修复。重合不证明抄写，未发现重合也不能排除历史覆盖。
JSON 输出；退出码 0 未发现线索，1 有待核对项，2 检查不完整。`
const dbFile = 'project.db'
const walFile = `${dbFile}-wal`
const validId = (id) =>
	typeof id === 'string' && /^[a-z0-9][a-z0-9_-]*$/.test(id)
const validSceneId = (id) => typeof id === 'string' && /^[0-9a-f]{8}$/.test(id)
const findings = []
class IncompleteScan extends Error {
	constructor(path, reason) {
		super(reason)
		this.path = path
	}
}
function report(code, path, reason, details = {}, classification = 'mismatch') {
	findings.push({ classification, code, path, reason, ...details })
}

// Never open the project through DomainProject: even opening it may replay intents.
// Remember missing files too: a WAL appearing during a scan invalidates the result.
function snapshot(root) {
	const seen = new Map()
	function stat(path) {
		const info = lstatSync(join(root, path), {
			bigint: true,
			throwIfNoEntry: false,
		})
		if (info && !info.isFile() && !info.isDirectory())
			throw new IncompleteScan(path, '路径为符号链接或特殊文件，未读取。')
		return info
	}
	function inspect(path) {
		if (!seen.has(path)) {
			const slash = path.lastIndexOf('/')
			if (slash !== -1) inspect(path.slice(0, slash))
			seen.set(path, stat(path))
		}
		return seen.get(path)
	}
	function verify() {
		for (const [path, before] of seen) {
			const after = stat(path)
			if (
				before?.ino !== after?.ino ||
				before?.ctimeNs !== after?.ctimeNs ||
				before?.size !== after?.size
			)
				throw new IncompleteScan(
					path,
					'检查期间工程发生变化，请关闭工程后重试。',
				)
		}
	}
	function list(path) {
		if (!inspect(path)) return []
		return readdirSync(join(root, path)).sort()
	}
	function document(path, required = true) {
		if (!inspect(path)) {
			if (required)
				report('missing-document', path, '目录或数据库引用的文件不存在。')
			return
		}
		const text = readFileSync(join(root, path), 'utf8')
		try {
			const doc = JSON.parse(text)
			if (doc?.formatVersion === 1) return doc
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error
		}
		report(
			'invalid-document',
			path,
			'文件不是可识别的工程 JSON，无法核对。',
			{},
			'unknown',
		)
	}
	return { inspect, verify, list, document }
}

function readDatabase(root, files) {
	if (!files.inspect(dbFile)?.isFile())
		throw new IncompleteScan(dbFile, '找不到工程数据库。')
	const journal = `${dbFile}-journal`
	if (files.inspect(journal))
		throw new IncompleteScan(
			journal,
			'存在回滚日志，无法确认数据库状态；未执行恢复。',
		)
	let temp
	try {
		let path = `${pathToFileURL(join(root, dbFile)).href}?immutable=1`
		if (files.inspect(walFile)?.size) {
			// immutable ignores WAL. SQLite may write -shm even with readOnly, so let
			// SQLite read committed frames only in a private copy, never in the project.
			const base = realpathSync(tmpdir())
			if (base === root || base.startsWith(`${root}${sep}`))
				throw new IncompleteScan(
					walFile,
					'临时目录位于工程内，无法安全隔离 WAL。',
				)
			temp = mkdtempSync(join(base, 'novelive-check-'))
			path = join(temp, dbFile)
			for (const name of [dbFile, walFile])
				copyFileSync(join(root, name), join(temp, name))
			files.verify()
			// SQLite may silently ignore an unrecognizable WAL as if it were empty.
			// Leave frame checksums, commit boundaries and stale tails to SQLite.
			const fd = openSync(join(temp, walFile), 'r')
			try {
				const header = Buffer.alloc(32)
				if (
					readSync(fd, header) !== header.length ||
					(header.readUInt32BE() & ~1) !== 0x377f0682
				)
					throw new IncompleteScan(
						walFile,
						'WAL 文件头不完整或无法识别，不能只按主库判断。',
					)
			} finally {
				closeSync(fd)
			}
		}
		const db = new DatabaseSync(path, { readOnly: true })
		try {
			db.exec(
				'PRAGMA trusted_schema=OFF; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY',
			)
			if (
				temp &&
				db.prepare('PRAGMA journal_mode').get().journal_mode !== 'wal'
			)
				throw new IncompleteScan(
					walFile,
					'数据库未使用 WAL 模式，无法判断日志归属。',
				)
			const tables = new Set(
				db
					.prepare("SELECT name FROM sqlite_schema WHERE type='table'")
					.all()
					.map((r) => r.name),
			)
			const column = (table, name) =>
				db
					.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?')
					.get(table, name)
			const sections = column('work', 'outline_sections')
				? 'outline_sections'
				: 'NULL'
			const active = column('chapter', 'participates_in_adaptation')
				? 'c.participates_in_adaptation'
				: '1'
			const works = db
				.prepare(
					`SELECT work_id workId,volume_id volumeId,${sections} sections FROM work ORDER BY work_id`,
				)
				.all()
			// Retired, merged chapters may still back a publication. Excluded chapters
			// remain in the sequence, but not in work.json (domain/outline/read.ts).
			const chapters = db
				.prepare(`SELECT c.work_id workId,c.volume_id volumeId,c.chapter_id chapterId,c.seq,${active} active FROM chapter c
				${tables.has('anchor_redirect') ? `WHERE NOT EXISTS (SELECT 1 FROM anchor_redirect d WHERE ${active}=0 AND d.work_id=c.work_id AND d.kind='chapter' AND d.old_id=c.chapter_id AND NOT EXISTS (SELECT 1 FROM json_each(d.successor_ids) WHERE value=c.chapter_id))` : ''}
				ORDER BY c.work_id,c.seq,c.chapter_id`)
				.all()
			const edits = new Map()
			if (tables.has('session_entry') && tables.has('session')) {
				for (const row of db
					.prepare(`SELECT s.work_id workId,e.entry_id syncId,e.content_json->>'collection' collection,e.content_json->>'entryId' entryId,
					e.content_json->>'scope' scope,e.content_json->>'workRevision' revision
					FROM session_entry e JOIN session s USING(session_id) WHERE e.kind='sync' AND e.content_json->>'kind'='bible_edit'
					ORDER BY revision`)
					.iterate()) {
					if (
						!['series', 'work'].includes(row.scope) ||
						!Number.isInteger(row.revision)
					)
						continue
					const key = `${row.workId}:${row.collection}:${row.entryId}`
					const history = edits.get(key) ?? {}
					history[row.scope] = {
						syncId: validId(row.syncId) ? row.syncId : undefined,
						revision: row.revision,
					}
					edits.set(key, history)
				}
			}
			if (
				tables.has('file_write_intent') &&
				db.prepare('SELECT 1 FROM file_write_intent LIMIT 1').get()
			)
				report(
					'pending-write',
					'project.db:file_write_intent',
					'有未完成的文件写入，磁盘内容可能不是最终版本；未执行恢复。',
					{},
					'unknown',
				)
			return { works, chapters, edits }
		} finally {
			db.close()
		}
	} finally {
		if (temp) rmSync(temp, { recursive: true })
	}
}

function ids(doc, field, path, valid = validId) {
	const result = new Set()
	if (!doc) return result
	if (!Array.isArray(doc[field]) || !doc[field].every(valid)) {
		report(
			'invalid-list',
			path,
			'目录编号列表格式不正确。',
			{ field },
			'unknown',
		)
		return result
	}
	for (const [index, id] of doc[field].entries()) {
		if (result.has(id))
			report('duplicate-id', path, '目录重复列出同一编号。', {
				field,
				id,
				index,
			})
		result.add(id)
	}
	return result
}

function compareDirectory(files, db) {
	const volumes = ids(files.document('series.json'), 'volumeIds', 'series.json')
	const owners = new Map()
	const targets = new Map()
	function target(volumeId, workId) {
		if (!validId(volumeId) || !validId(workId))
			throw new IncompleteScan(
				'project.db:work',
				'数据库中的卷或作品编号格式不正确。',
			)
		if (!targets.has(volumeId)) targets.set(volumeId, new Map())
		const works = targets.get(volumeId)
		if (!works.has(workId)) works.set(workId, [])
		return works.get(workId)
	}
	for (const row of db.works) {
		const { volumeId, workId } = row
		target(volumeId, workId)
		const sections = new Set()
		for (const section of JSON.parse(row.sections ?? '[]')) {
			if (section.workIds.includes(workId) && !volumes.has(section.volumeId))
				sections.add(section.volumeId)
		}
		owners.set(workId, { volumeId, sections, seq: 0 })
	}
	for (const { workId, volumeId, chapterId, seq, active } of db.chapters) {
		if (![workId, volumeId, chapterId].every(validId))
			throw new IncompleteScan(
				'project.db:chapter',
				'数据库中的章节归属或编号格式不正确。',
			)
		const owner = owners.get(workId)
		const ref = { workId, volumeId, chapterId }
		if (!owner)
			report(
				'missing-work-row',
				'project.db:chapter',
				'章节所属作品不在数据库中。',
				ref,
			)
		else if (++owner.seq !== seq)
			report(
				'invalid-sequence',
				'project.db:chapter.seq',
				'全作章节序号重复或不连续。',
				{ ...ref, seq, expected: owner.seq },
			)
		const section = owner?.sections.has(volumeId)
		const physical = section ? owner.volumeId : volumeId
		const order = target(physical, workId)
		if (active) order.push(chapterId)
		if (!section && !volumes.has(volumeId))
			report(
				'missing-target',
				'series.json',
				'章节目标卷既未列入系列，也不是本作的目录分区。',
				ref,
			)
		const dir = `volumes/${volumeId}/works/${workId}/chapters/${chapterId}`
		const path = `${dir}/chapter.json`
		const chapter = files.document(path)
		if (chapter && chapter.chapterId !== chapterId)
			report('wrong-chapter', path, '文件内章节编号与数据库不符。', ref)
		for (const sceneId of ids(chapter, 'sceneIds', path, validSceneId)) {
			const scene = `${dir}/${sceneId}.nvs`
			if (!files.inspect(scene)?.isFile())
				report('missing-scene', scene, '章节引用的场景文件不存在。', {
					...ref,
					sceneId,
				})
		}
	}
	// Include unlisted metadata on disk, but not leftover directories or section mirrors.
	for (const volumeId of files.list('volumes').filter(validId)) {
		const dir = `volumes/${volumeId}`
		if (!targets.has(volumeId) && files.inspect(`${dir}/volume.json`))
			targets.set(volumeId, new Map())
		for (const workId of files.list(`${dir}/works`).filter(validId)) {
			if (files.inspect(`${dir}/works/${workId}/work.json`))
				target(volumeId, workId)
		}
	}
	const workDirs = []
	for (const volumeId of new Set([...volumes, ...targets.keys()])) {
		const path = `volumes/${volumeId}/volume.json`
		const volume = files.document(path)
		if (!volumes.has(volumeId))
			report('unlisted-volume', 'series.json', '实体卷未列入系列。', {
				volumeId,
			})
		if (volume && volume.volumeId !== volumeId)
			report('wrong-volume', path, '卷编号与路径不符。', { volumeId })
		const listed = ids(volume, 'workIds', path)
		const works = targets.get(volumeId) ?? new Map()
		for (const workId of new Set([...listed, ...works.keys()])) {
			const dir = `volumes/${volumeId}/works/${workId}`
			const workPath = `${dir}/work.json`
			workDirs.push({ dir, workId })
			if (volume && !listed.has(workId))
				report('unlisted-work', path, '卷未列出目标作品。', {
					workId,
					volumeId,
				})
			if (!owners.has(workId))
				report('missing-work-row', workPath, '目录中的作品不在数据库中。', {
					workId,
					volumeId,
				})
			const work = files.document(workPath)
			if (!work) continue
			if (work.workId !== workId)
				report('wrong-work', workPath, '作品编号与路径不符。', { workId })
			const actual = ids(work, 'chapterIds', workPath)
			const expected = new Set(works.get(workId))
			for (const chapterId of expected)
				if (!actual.has(chapterId))
					report('missing-chapter', workPath, '目录缺少数据库中的参与章节。', {
						chapterId,
					})
			for (const chapterId of actual)
				if (!expected.has(chapterId))
					report(
						'extra-chapter',
						workPath,
						'目录中的章节不属于本卷、本作的参与章节。',
						{ chapterId },
					)
			const common = [...actual].filter((id) => expected.has(id))
			let index = 0
			for (const chapterId of expected) {
				if (!actual.has(chapterId)) continue
				if (common[index] !== chapterId) {
					report('chapter-order', workPath, '共有章节顺序与数据库 seq 不符。', {
						chapterId,
						actualChapterId: common[index],
						commonIndex: index,
					})
					break
				}
				index++
			}
		}
	}
	return workDirs
}

// Structural coincidences (id, status, name, category, empty defaults) alone
// are not evidence. Only report field names, never values or free-form keys.
const contentFields = [
	'description',
	'originalName',
	'aliases',
	'identity',
	'addresses',
	'personality',
	'speech',
	'appearance',
	'costumes',
	'expressions',
	'references',
	'voice',
	'knows',
	'changes',
	'variants',
	'event',
	'storyTime',
	'narration',
	'negativePrompts',
	'supplement',
	'written',
	'pronunciation',
	'note',
]
function compareBible(files, workDirs, edits) {
	const paths = new Map([
		['bible/relations.json', 'relation'],
		['bible/timeline.json', 'timeline'],
		['bible/foreshadowing.json', 'foreshadowing'],
		['bible/style.json', 'style'],
		['glossary.json', 'glossary'],
	])
	for (const collection of ['character', 'location']) {
		const dir = `bible/${collection}s`
		for (const name of files.list(dir))
			if (name.endsWith('.json') && validId(name.slice(0, -5)))
				paths.set(`${dir}/${name}`, collection)
	}
	function entries(path) {
		const doc = files.document(path, false)
		if (!doc) return []
		if (
			!Array.isArray(doc.entries) ||
			!doc.entries.every((e) => validId(e?.id))
		) {
			report('invalid-entries', path, '无法核对设定条目。', {}, 'unknown')
			return []
		}
		return doc.entries
	}
	for (const [path, collection] of paths) {
		const series = new Map(entries(path).map((entry) => [entry.id, entry]))
		if (!series.size) continue
		for (const { dir, workId } of workDirs) {
			const workPath = `${dir}/${path}`
			for (const local of entries(workPath)) {
				const shared = series.get(local.id)
				if (!shared) continue
				const fields = contentFields.filter((key) => {
					const value = local[key]
					return (
						(typeof value === 'string'
							? value.trim()
							: value && Object.keys(value).length) &&
						isDeepStrictEqual(value, shared[key])
					)
				})
				if (!fields.length) continue
				const history = edits.get(`${workId}:${collection}:${local.id}`)
				const later =
					history?.series &&
					history.work &&
					history.series.revision > history.work.revision
				report(
					'series-work-overlap',
					path,
					later
						? '同编号条目内容重合，本作编辑之后有系列编辑记录。可能有意共享，不能证明抄写。'
						: '同编号条目内容重合，缺少足以判断写入先后的记录，来源不明。',
					{ workPath, collection, entryId: local.id, fields, history },
					later ? 'suspected' : 'unknown',
				)
			}
		}
	}
}

const args = process.argv.slice(2)
if (args.length !== 1 || args[0] === '--help') {
	console.log(usage)
	process.exitCode = args[0] === '--help' ? 0 : 2
} else {
	try {
		const root = realpathSync(args[0])
		const files = snapshot(root)
		const db = readDatabase(root, files)
		const works = compareDirectory(files, db)
		compareBible(files, works, db.edits)
		files.verify()
	} catch (error) {
		// Never print SQLite/JSON exceptions: they can quote private contents.
		findings.length = 0
		report(
			'scan-failed',
			error instanceof IncompleteScan ? error.path : '.',
			error instanceof IncompleteScan
				? error.message
				: '工程不可读或格式不支持。请关闭工程后检查文件和数据库。',
			{},
			'unknown',
		)
	}
	const complete = !findings.some(
		(f) => f.classification === 'unknown' && f.code !== 'series-work-overlap',
	)
	console.log(JSON.stringify({ complete, findings }, null, 2))
	process.exitCode = !complete ? 2 : findings.length ? 1 : 0
}
