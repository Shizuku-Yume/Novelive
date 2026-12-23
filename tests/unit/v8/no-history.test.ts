import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import {
	type CreatorRuntime,
	createCreatorRuntime,
} from '../../../packages/creator/src/app/host'
import {
	type Command,
	type CommandInput,
	type CommandOutput,
	commands,
} from '../../../packages/creator/src/contract'
import { createScriptTools } from '../../../packages/creator/src/crew/tools/script'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import { imageSmokeConfig } from '../../fixtures/image-models/smoke-config'
import { createTestCipher } from '../../fixtures/test-cipher'
import {
	scope,
	series,
	volume,
	work,
} from '../../fixtures/work-packages/series'

const { workId, volumeId } = scope
const chapterId = 'ch-1'
const sceneId = '12345678'
const target = { workId, chapterId }
const chapter = { ...target, volumeId }
const scenePath = projectFiles.scene(chapter, sceneId)
const original = ': 庭院里起风了。'
const edited = ': 雨落进庭院。'
const source = [
	'scene 庭院',
	'source p0001-p0001',
	'',
	`${original} #cafe`,
	': 门开了。 #beef',
	'',
].join('\n')
const signal = new AbortController().signal
let root: string
let runtime: CreatorRuntime
let project: DomainProject

function start() {
	return createCreatorRuntime({
		dataDir: join(root, 'data'),
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
}
function call<K extends Command>(name: K, input: CommandInput<K>) {
	return runtime.registry.run(name, input, signal) as Promise<CommandOutput<K>>
}
function edit(
	editorId: string,
	expectedRevision: string,
	previous: string,
	next: string,
) {
	return call('editor.editLine', {
		...target,
		sceneId,
		editorId,
		expectedRevision,
		edit: { kind: 'text', lineId: 'cafe', previous, next },
	})
}

beforeEach(async () => {
	vi.stubEnv('NL_REPLAY', 'strict')
	vi.stubEnv('NL_CASSETTE_DIR', 'tests/fixtures/cassettes')
	root = await mkdtemp(join(tmpdir(), 'novelive-change-cards-'))
	project = await DomainProject.create(join(root, 'project'), {
		...series,
		formatVersion,
		volumeIds: [volumeId],
	})
	await project.write(projectFiles.volume(volumeId), {
		...volume,
		formatVersion,
		workIds: [workId],
	})
	await project.write(projectFiles.work(volumeId, workId), {
		...work,
		formatVersion,
		chapterIds: [chapterId],
	})
	await project.write(projectFiles.chapter(chapter), {
		formatVersion,
		chapterId,
		title: '庭院',
		sceneIds: [sceneId],
		paragraphIds: ['p0001'],
		cg: [],
	})
	await project.writeFile(scenePath, source)
	await project.writeFile(projectFiles.chapterText(chapterId), '庭院里起风了。')
	project.store.upsertWork({ workId, volumeId, title: work.title })
	project.store.upsertChapter({
		...chapter,
		title: '庭院',
		seq: 1,
		status: 'published',
		published: true,
	})
	await mkdir(join(root, 'data', 'projects'), { recursive: true })
	await writeFile(join(root, 'data', 'projects', workId), project.root)
	runtime = start()
})
afterEach(async () => {
	await runtime.shutdown()
	project.close()
	await rm(root, { recursive: true, force: true })
	vi.unstubAllEnvs()
})

it('exposes current state and pending actions but no persisted history, inverse, or manual Bible text entry points', async () => {
	const snapshot = await call('editor.open', target)
	expect(snapshot.chapter).not.toHaveProperty('undoLines')
	expect(await call('editor.pendingResults', { workId })).toEqual({
		results: [],
	})
	for (const key of [
		'editor.undo',
		'editor.history',
		'editor.resolveHistoryAsset',
		'session.proposal.undo',
		'bibleAssets.restoreVersion',
		'bible.patch',
		'bibleAssets.updateEntry',
	]) {
		expect(Object.hasOwn(commands, key), key).toBe(false)
	}
	const objects = project.database
		.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table','index')")
		.all()
		.map((row) => String(row.name))
	expect(objects).toContain('pending_action')
	expect(
		objects.filter((name) => /^(?:asset_version|history)(?:_|$)/.test(name)),
	).toEqual([])
	const columns = (table: string) =>
		project.database
			.prepare('SELECT name FROM pragma_table_info(?)')
			.all(table)
			.map((row) => row.name)
	expect(columns('proposal')).not.toContain('tier')
	expect(columns('proposal')).not.toContain('undo_snapshot_json')
	expect(columns('asset')).not.toContain('active_version_id')
	expect(columns('asset')).toContain('current_content_json')
	expect(columns('session_entry')).toContain('seq')
	expect(columns('session_entry')).not.toContain('parent_id')
})

it('freezes a non-executable text change at commit, survives later edits and re-opening, and retains a linear conversation', async () => {
	const { editorId, chapter: opened } = await call('editor.open', target)
	const first = await edit(editorId, opened.revision, original, edited)
	expect(first.scenes[0].nvs).toContain(`${edited} #cafe`)
	const list = await call('session.list', { workId, role: 'writer' })
	const writer = list.sessions.find(
		(session) =>
			session.anchorKind === 'chapter' && session.anchorId === chapterId,
	)
	if (!writer) throw new Error('Missing chapter session')
	const entries = async () =>
		(await call('session.get', { workId, sessionId: writer.sessionId })).entries
	const before = (await entries()).filter((entry) => entry.card?.change)
	expect(before).toHaveLength(1)
	expect(before[0].card?.change).toEqual({
		kind: 'text',
		before: original.slice(2),
		after: edited.slice(2),
	})
	expect(before[0].card?.actions ?? []).toEqual([])
	const third = ': 雨停了。'
	await edit(editorId, first.revision, edited, third)
	await runtime.shutdown()
	runtime = start()
	const reopened = await call('editor.snapshot', target)
	expect(reopened.chapter.scenes[0].nvs).toContain(third)
	const all = await entries()
	expect(all.map((entry) => entry.seq)).toEqual(all.map((_, i) => i + 1))
	const changes = all.filter((entry) => entry.card?.change)
	expect(changes).toHaveLength(2)
	expect(changes[0].entryId).toBe(before[0].entryId)
	expect(changes[0].card).toEqual(before[0].card)
	expect(changes[1].card?.change).toEqual({
		kind: 'text',
		before: edited.slice(2),
		after: third.slice(2),
	})
	expect(project.store.getChapter(workId, chapterId)?.revision).toBe(3)
})

it('rolls back revision, message, intent and file together when change-card persistence fails', async () => {
	const { editorId, chapter: opened } = await call('editor.open', target)
	project.database.exec(
		"CREATE TRIGGER reject_change BEFORE INSERT ON session_entry WHEN NEW.kind='card' BEGIN SELECT RAISE(ABORT,'card rejected'); END",
	)
	await expect(
		edit(editorId, opened.revision, original, edited),
	).rejects.toThrow('card rejected')
	expect((await project.readFile(scenePath)).toString()).toBe(source)
	expect(project.store.getChapter(workId, chapterId)?.revision).toBe(1)
	expect(
		project.database.prepare('SELECT * FROM file_write_intent').all(),
	).toEqual([])
	expect(
		(await call('session.list', { workId, role: 'writer' })).sessions,
	).toEqual([])
	project.database.exec('DROP TRIGGER reject_change')
	expect(
		(await edit(editorId, opened.revision, original, edited)).scenes[0].nvs,
	).toContain(edited)
})

it('adopts a strictly replayed redraw through the editor without archiving the previous file or double-bumping its revision', async () => {
	await call('config.update', {
		models: {
			image: imageSmokeConfig('https://relay.invalid', 'offline-placeholder'),
		},
	})
	const { generate } = await call('model.testImage', {})
	if (!generate.ok) throw new Error(generate.error.message)
	const image = await readFile(join(runtime.cacheDir, generate.path))
	const assetId = 'courtyard/day'
	const path = 'assets/backgrounds/courtyard/day.webp'
	await project.write(projectFiles.assetRegistry({ level: 'series' }), {
		formatVersion,
		entries: [
			{ id: assetId, path, type: 'location', status: 'drawn', aliases: [] },
		],
	})
	await project.writeFile(
		path,
		await sharp({
			create: { width: 48, height: 32, channels: 3, background: '#666' },
		})
			.webp()
			.toBuffer(),
	)
	project.store.upsertAsset({
		workId,
		assetId,
		kind: 'location',
		metadata: { locationId: 'courtyard' },
		scopeLevel: 'series',
		scopeId: 'series',
		filePath: path,
		status: 'drawn',
		revision: 1,
	})
	const candidateId = randomUUID()
	const candidatePath = `candidates/redraw/${assetId}/${candidateId}.webp`
	await project.writeFile(candidatePath, image)
	const prior = await call('editor.imageRevision', { workId, assetId })
	const result = await call('editor.selectImage', {
		workId,
		assetId,
		expectedRevision: prior.revision,
		candidateId,
	})
	expect(result.revision).not.toBe(prior.revision)
	expect(await call('editor.imageRevision', { workId, assetId })).toEqual(
		result,
	)
	expect(project.store.getAsset(workId, assetId)).toMatchObject({
		revision: 2,
		currentContent: {
			path,
			contentId: createHash('sha256')
				.update(await project.readFile(path))
				.digest('hex'),
		},
	})
	expect(await project.exists(candidatePath)).toBe(false)
	expect(await project.exists('history')).toBe(false)
})

it('commits the writer tool file, revision, sync and display card together, even when the proposal insert fails after the card', async () => {
	const { session } = await call('session.open', {
		workId,
		role: 'writer',
		anchorKind: 'chapter',
		anchorId: chapterId,
	})
	const { sessionId } = session
	const tool = createScriptTools({
		project,
		workId,
		volumeId,
		role: 'writer',
		sessionId,
	}).find((tool) => tool.name === 'edit_scene')
	if (!tool) throw new Error('Missing edit_scene')
	const next = source.replace(original, edited)
	const save = () =>
		tool.execute('writer-edit', {
			chapterId,
			sceneId,
			mode: 'replace_scene',
			script: next,
		})
	const initial = await call('session.get', { workId, sessionId })
	project.database.exec(
		"CREATE TRIGGER reject_proposal BEFORE INSERT ON proposal BEGIN SELECT RAISE(ABORT,'rejected'); END",
	)
	expect((await save()).isError).toBe(true)
	expect(project.store.getChapter(workId, chapterId)?.revision).toBe(1)
	expect((await project.readFile(scenePath)).toString()).toBe(source)
	expect(
		project.database.prepare('SELECT * FROM file_write_intent').all(),
	).toEqual([])
	const failed = await call('session.get', { workId, sessionId })
	expect(failed.entries).toEqual(initial.entries)
	expect(failed.proposals).toEqual(initial.proposals)
	project.database.exec('DROP TRIGGER reject_proposal')
	expect((await save()).isError).not.toBe(true)
	expect((await project.readFile(scenePath)).toString()).toBe(next)
	expect(project.store.getChapter(workId, chapterId)?.revision).toBe(2)
	const detail = await call('session.get', { workId, sessionId })
	expect(detail.entries.some((entry) => entry.kind === 'sync')).toBe(true)
	const changes = detail.entries.filter((entry) => entry.card?.change)
	expect(changes).toHaveLength(1)
	expect(changes[0].card?.change).toEqual({
		kind: 'text',
		before: original.slice(2),
		after: edited.slice(2),
	})
	expect(
		project.store.getProposal(changes[0].card?.cardId ?? ''),
	).toMatchObject({
		status: 'executed',
		targetRevision: 2,
		entryId: changes[0].entryId,
	})
})
