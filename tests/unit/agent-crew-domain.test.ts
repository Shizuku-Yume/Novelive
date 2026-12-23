import {
	mkdir,
	mkdtemp,
	readFile,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
	type Character,
	formatVersion,
	type Location,
	type ProjectScope,
	projectFiles,
	type Series,
} from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
	adoptFormalAssetCandidate,
	applyManualBibleEdit,
	DOMAIN_CORE_TABLES,
	DOMAIN_DB_VERSION,
	DomainAssetError,
	DomainProject,
	DomainProjectError,
	DomainScriptError,
	deleteAttachment,
	getAssetCandidate,
	importSourceIntoProject,
	isAttachmentPath,
	listAssetCandidates,
	listAttachments,
	readAttachment,
	readChapterScripts,
	readSceneScript,
	registerPainterCandidate,
	replaceAssetWithLocalUpload,
	resolveInheritedAssetRegistry,
	resolveInheritedBible,
	saveAttachment,
	saveCharacterOverride,
	saveSceneScript,
	withAssetWriteLock,
	withChapterWriteLock,
} from '../../packages/creator/src/domain'

const SCRATCH_BASE = '/tmp/ac-04/tests-and-barrel'
const VOLUME_ID = 'v1'
const WORK_ID = '1b4833c0-f854-4ca4-aec8-eea2752f030a'
const CHAPTER_ID = 'ch1'
const SCENE_ID = 'aaaabbbb'

const baseSeries: Series = {
	formatVersion,
	seriesId: 'agent-crew-series',
	title: 'Agent Crew Test Series',
	volumeIds: [VOLUME_ID],
}

const VALID_NVS = [
	'scene 空屋',
	'source p0001',
	'@bg cafe/dusk fade 0.5',
	': 她推开了门。',
	'ada: 你来得正好。',
].join('\n')

const INVALID_NVS = 'scene \n@bg\nada: {unclosed\n'

function makeCharacter(
	id: string,
	name: string,
	hairColor: string,
	clothing = 'school uniform',
): Character {
	return {
		id,
		status: 'confirmed',
		name,
		aliases: [name],
		figure: { gender: 'female', age: 'teen' },
		appearance: {
			description: `${name} with ${hairColor} hair wearing ${clothing}`,
			anchorFeatures: [`${hairColor} hair`, clothing],
			keyColors: {
				hair: hairColor,
				eyes: 'amber',
				clothing,
			},
		},
		costumes: [{ id: 'uniform', description: clothing }],
	}
}

function makeLocation(id: string, name: string, description: string): Location {
	return {
		id,
		status: 'confirmed',
		name,
		description,
		variants: [{ id: 'dusk', description: `${description} at dusk` }],
	}
}

async function createPngBuffer(
	r: number,
	g: number,
	b: number,
): Promise<Buffer> {
	return sharp({
		create: {
			width: 16,
			height: 16,
			channels: 4,
			background: { r, g, b, alpha: 1 },
		},
	})
		.png()
		.toBuffer()
}

describe('agent-crew domain layer', () => {
	let scratchDir = ''
	const openProjects: DomainProject[] = []

	async function createProject(name = 'proj'): Promise<{
		project: DomainProject
		root: string
	}> {
		const root = join(scratchDir, name)
		const project = await DomainProject.create(root, baseSeries)
		openProjects.push(project)
		project.store.upsertWork({
			workId: WORK_ID,
			volumeId: VOLUME_ID,
			title: 'Test Work',
		})
		return { project, root }
	}

	async function reopenProject(root: string): Promise<DomainProject> {
		const project = await DomainProject.open(root)
		openProjects.push(project)
		return project
	}

	beforeEach(async () => {
		await mkdir(SCRATCH_BASE, { recursive: true })
		scratchDir = await mkdtemp(join(SCRATCH_BASE, 'domain-test-'))
	})

	afterEach(async () => {
		while (openProjects.length > 0) {
			const proj = openProjects.pop()
			proj?.close()
		}
		if (scratchDir) {
			await rm(scratchDir, { recursive: true, force: true })
		}
	})

	describe('clean single-version project.db', () => {
		it('creates all core tables + auxiliary tables, PRAGMA user_version = 1, and zero legacy tables', async () => {
			const { project } = await createProject('schema')

			const versionRow = project.database
				.prepare('PRAGMA user_version')
				.get() as { user_version: number }
			expect(versionRow.user_version).toBe(DOMAIN_DB_VERSION)
			expect(DOMAIN_DB_VERSION).toBe(1)

			const tableRows = project.database
				.prepare(
					"SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
				)
				.all() as Array<{ name: string }>
			const tableNames = tableRows.map((row) => row.name)

			expect(DOMAIN_CORE_TABLES).toHaveLength(29)
			expect(DOMAIN_CORE_TABLES).toContain('crew_alert')
			expect(DOMAIN_CORE_TABLES.slice(-9)).toEqual([
				'workflow_gate',
				'gate_part',
				'crew_item',
				'decision',
				'asset_attempt',
				'asset_resolution',
				'chapter_publication',
				'workflow_step_state',
				'chapter_asset_ref',
			])
			for (const coreTable of DOMAIN_CORE_TABLES) {
				expect(tableNames).toContain(coreTable)
			}
			expect(tableNames).toContain('source_paragraph')
			expect(tableNames).not.toContain('history')
			expect(tableNames).not.toContain('asset_version')
			expect(tableNames).toContain('pending_action')
			expect(tableNames).toContain('file_write_intent')
			const forbiddenLegacyTables = [
				'agent_run',
				'agent_event',
				'trace_image',
				'run',
				'run_step',
				'task',
				'task_dep',
				'visual_card',
				'visual_candidate',
				'visual_note',
				'visual_current',
				'preparation_state',
				'resynthesis_job',
			]
			for (const legacy of forbiddenLegacyTables) {
				expect(tableNames).not.toContain(legacy)
			}
		})

		it('rejects databases with unsupported user_version (0 or 19)', async () => {
			for (const badVersion of [0, 19]) {
				const dir = join(scratchDir, `legacy-v${badVersion}`)
				await mkdir(dir, { recursive: true })
				await writeFile(
					join(dir, projectFiles.series.path),
					JSON.stringify(baseSeries),
					'utf8',
				)
				const rawDb = new DatabaseSync(join(dir, projectFiles.database))
				rawDb.exec(`PRAGMA user_version = ${badVersion}`)
				rawDb.exec('CREATE TABLE work (work_id TEXT PRIMARY KEY)')
				rawDb.close()

				let caught: unknown
				try {
					await DomainProject.open(dir)
				} catch (error) {
					caught = error
				}
				expect(caught).toBeInstanceOf(DomainProjectError)
				expect((caught as DomainProjectError).code).toBe('unsupported_database')
			}
		})

		it('stores linear session_entry seq without parent_id and supports focus_json round-trip', async () => {
			const { project } = await createProject('session-entries')
			const columns = project.database
				.prepare("PRAGMA table_info('session_entry')")
				.all() as Array<{ name: string }>
			const columnNames = columns.map((col) => col.name)
			expect(columnNames).not.toContain('parent_id')
			expect(columnNames).toContain('seq')
			expect(columnNames).toContain('focus_json')

			const session = project.store.createSession({
				workId: WORK_ID,
				role: 'producer',
				anchorKind: 'work',
				anchorId: WORK_ID,
				title: 'Producer Session',
				origin: 'user',
			})

			const focus = {
				kind: 'sentence' as const,
				id: 's01',
				chapterId: CHAPTER_ID,
				sceneId: SCENE_ID,
				sentenceId: 's01',
				label: 'Opening line',
			}
			const e1 = project.store.appendSessionEntry({
				sessionId: session.sessionId,
				kind: 'message',
				actor: 'user',
				focus,
				content: { text: 'Tighten pacing' },
			})
			const e2 = project.store.appendSessionEntry({
				sessionId: session.sessionId,
				kind: 'message',
				actor: 'producer',
				content: { text: 'Reviewing scene 1' },
			})
			const e3 = project.store.appendSessionEntry({
				sessionId: session.sessionId,
				kind: 'sync',
				actor: 'director',
				content: { kind: 'scene_done' },
			})

			expect([e1.seq, e2.seq, e3.seq]).toEqual([1, 2, 3])
			const listed = project.store.listSessionEntries(session.sessionId)
			expect(listed.map((entry) => entry.seq)).toEqual([1, 2, 3])
			expect(listed[0]?.focus).toEqual(focus)
			expect(listed[1]?.focus).toBeNull()
		})

		it('persists session metadata and gates canReuseSessionStep on done + !steered + matching inputHash', async () => {
			const { project } = await createProject('session-reuse')
			const parent = project.store.createSession({
				workId: WORK_ID,
				role: 'producer',
				anchorKind: 'work',
				anchorId: WORK_ID,
				title: 'Parent Producer',
				origin: 'user',
			})

			const child = project.store.createSession({
				workId: WORK_ID,
				role: 'director',
				anchorKind: 'chapter',
				anchorId: CHAPTER_ID,
				linkedSessionId: parent.sessionId,
				title: 'Director Ch1',
				status: 'running',
				origin: 'pipeline',
				inputHash: 'hash-v1',
				steered: false,
			})

			expect(child.anchorKind).toBe('chapter')
			expect(child.anchorId).toBe(CHAPTER_ID)
			expect(child.linkedSessionId).toBe(parent.sessionId)
			expect(child.origin).toBe('pipeline')
			expect(child.inputHash).toBe('hash-v1')
			expect(child.steered).toBe(false)

			expect(
				project.store.canReuseSessionStep(child.sessionId, 'hash-v1'),
			).toBe(false)

			project.store.updateSessionStatus(child.sessionId, 'done')
			expect(
				project.store.canReuseSessionStep(child.sessionId, 'hash-v1'),
			).toBe(true)
			expect(
				project.store.canReuseSessionStep(child.sessionId, 'hash-v2'),
			).toBe(false)

			project.store.markSessionSteered(child.sessionId, true)
			expect(
				project.store.canReuseSessionStep(child.sessionId, 'hash-v1'),
			).toBe(false)

			project.store.markSessionSteered(child.sessionId, false)
			project.store.setSessionInputHash(child.sessionId, 'hash-v2')
			expect(
				project.store.canReuseSessionStep(child.sessionId, 'hash-v2'),
			).toBe(true)
		})

		it('enforces workflow_plan gate schema and merges work -> volume -> chapter overrides', async () => {
			const { project } = await createProject('workflow')

			expect(() =>
				project.store.upsertWorkflowPlan({
					workId: WORK_ID,
					scopeKind: 'work',
					scopeId: WORK_ID,
					updatedBy: 'user',
					steps: [
						{
							stepId: 's1',
							role: 'writer',
							enabled: true,
							// @ts-expect-error testing runtime schema check for invalid gate
							gate: 'invalid_gate',
						},
					],
				}),
			).toThrow(DomainProjectError)

			project.store.upsertWorkflowPlan({
				workId: WORK_ID,
				scopeKind: 'work',
				scopeId: WORK_ID,
				updatedBy: 'user',
				steps: [
					{ stepId: 'write', role: 'writer', enabled: true, gate: 'auto' },
					{ stepId: 'direct', role: 'director', enabled: true, gate: 'auto' },
					{ stepId: 'paint', role: 'painter', enabled: true, gate: 'manual' },
				],
			})
			project.store.upsertWorkflowPlan({
				workId: WORK_ID,
				scopeKind: 'volume',
				scopeId: VOLUME_ID,
				updatedBy: 'producer',
				steps: [
					{
						stepId: 'direct',
						role: 'director',
						enabled: true,
						gate: 'manual',
					},
				],
			})
			project.store.upsertWorkflowPlan({
				workId: WORK_ID,
				scopeKind: 'chapter',
				scopeId: CHAPTER_ID,
				updatedBy: 'user',
				steps: [
					{
						stepId: 'paint',
						role: 'painter',
						enabled: true,
						gate: 'auto',
					},
					{
						stepId: 'review',
						role: 'reviewer',
						enabled: true,
						gate: 'manual',
					},
				],
			})

			const merged = project.store.resolveWorkflowPlan(WORK_ID, {
				volumeId: VOLUME_ID,
				chapterId: CHAPTER_ID,
			})
			expect(merged).toEqual([
				{ stepId: 'write', role: 'writer', enabled: true, gate: 'auto' },
				{
					stepId: 'direct',
					role: 'director',
					enabled: true,
					gate: 'manual',
				},
				{ stepId: 'paint', role: 'painter', enabled: true, gate: 'auto' },
				{
					stepId: 'review',
					role: 'reviewer',
					enabled: true,
					gate: 'manual',
				},
			])
		})

		it('queries role_rule including all + role-specific + optional chapter scoping', async () => {
			const { project } = await createProject('rules')

			const rAll = project.store.addRoleRule({
				workId: WORK_ID,
				role: 'all',
				text: 'Preserve consistent character names.',
			})
			const rWriterGlobal = project.store.addRoleRule({
				workId: WORK_ID,
				role: 'writer',
				text: 'Keep dialogue concise.',
			})
			const rWriterCh1 = project.store.addRoleRule({
				workId: WORK_ID,
				role: 'writer',
				scopeChapterId: CHAPTER_ID,
				text: 'Emphasize rain atmosphere.',
			})
			project.store.addRoleRule({
				workId: WORK_ID,
				role: 'writer',
				scopeChapterId: 'ch2',
				text: 'Only for chapter 2.',
			})
			project.store.addRoleRule({
				workId: WORK_ID,
				role: 'painter',
				text: 'Use watercolor textures.',
			})

			const ch1WriterRules = project.store.listRoleRules(WORK_ID, {
				role: 'writer',
				chapterId: CHAPTER_ID,
				enabledOnly: true,
			})
			expect(ch1WriterRules.map((rule) => rule.ruleId)).toEqual([
				rAll.ruleId,
				rWriterGlobal.ruleId,
				rWriterCh1.ruleId,
			])

			project.store.toggleRoleRule(rWriterCh1.ruleId, false)
			const enabledAfterToggle = project.store.listRoleRules(WORK_ID, {
				role: 'writer',
				chapterId: CHAPTER_ID,
				enabledOnly: true,
			})
			expect(enabledAfterToggle.map((rule) => rule.ruleId)).toEqual([
				rAll.ruleId,
				rWriterGlobal.ruleId,
			])
		})

		it('records usage and summarizes by day, model, and role', async () => {
			const { project } = await createProject('usage')
			const day1 = new Date(2026, 11, 1, 10).getTime()
			const day2 = new Date(2026, 11, 2, 12).getTime()

			project.store.recordUsage({
				workId: WORK_ID,
				role: 'writer',
				model: 'gpt-5',
				connection: 'openai',
				inputTokens: 1000,
				outputTokens: 400,
				requestKey: 'r1',
				kind: 'text',
				now: day1,
			})
			project.store.recordUsage({
				workId: WORK_ID,
				role: 'director',
				model: 'gpt-5',
				connection: 'openai',
				inputTokens: 500,
				outputTokens: 200,
				requestKey: 'r2',
				kind: 'text',
				now: day1 + 1000,
			})
			project.store.recordUsage({
				workId: WORK_ID,
				role: 'painter',
				model: 'imagen-4',
				connection: 'google',
				imageCount: 2,
				requestKey: 'r3',
				kind: 'image',
				now: day2,
			})

			const byDay = project.store.summarizeUsage(WORK_ID, 'day')
			expect(byDay).toEqual([
				{
					groupKey: '2026-12-01',
					inputTokens: 1500,
					outputTokens: 600,
					cacheReadTokens: 0,
					imageCount: 0,
					requestCount: 2,
				},
				{
					groupKey: '2026-12-02',
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					imageCount: 2,
					requestCount: 1,
				},
			])

			const byModel = project.store.summarizeUsage(WORK_ID, 'model')
			expect(byModel.map((row) => [row.groupKey, row.requestCount])).toEqual([
				['gpt-5', 2],
				['imagen-4', 1],
			])

			const byRole = project.store.summarizeUsage(WORK_ID, 'role')
			expect(byRole.map((row) => [row.groupKey, row.inputTokens])).toEqual([
				['director', 500],
				['painter', 0],
				['writer', 1000],
			])
		})
	})

	describe('atomic proposal approval', () => {
		it('allows concurrent approveProposal calls to execute only once', async () => {
			const { project } = await createProject('proposal-race')
			const session = project.store.createSession({
				workId: WORK_ID,
				role: 'writer',
				anchorKind: 'chapter',
				anchorId: CHAPTER_ID,
				title: 'Writer Ch1',
				origin: 'pipeline',
			})
			const proposal = project.store.createProposal({
				workId: WORK_ID,
				sessionId: session.sessionId,
				actionKind: 'save_script',
				targetKind: 'chapter',
				targetId: CHAPTER_ID,
				targetRevision: 1,
				summary: { title: 'Confirm rewrite' },
			})

			let execCount = 0
			const gate = Promise.withResolvers<void>()
			const firstPromise = project.store.approveProposal(
				proposal.proposalId,
				async () => {
					execCount += 1
					await gate.promise
					return 'ran'
				},
			)
			const secondPromise = project.store.approveProposal(
				proposal.proposalId,
				async () => {
					execCount += 1
					return 'ran'
				},
			)
			gate.resolve()
			const [first, second] = await Promise.all([firstPromise, secondPromise])

			expect(execCount).toBe(1)
			const results = [first, second]
			const succeeded = results.filter((item) => item.ok)
			const rejected = results.filter((item) => !item.ok)
			expect(succeeded).toHaveLength(1)
			expect(rejected).toHaveLength(1)
			expect(rejected[0]).toMatchObject({
				ok: false,
				reason: 'already_resolved',
			})
			expect(project.store.getProposal(proposal.proposalId)?.status).toBe(
				'executed',
			)
		})

		it('persists pending proposal across close/reopen and approves once after restart', async () => {
			const { project, root } = await createProject('proposal-restart')
			const session = project.store.createSession({
				workId: WORK_ID,
				role: 'director',
				anchorKind: 'chapter',
				anchorId: CHAPTER_ID,
				title: 'Director Ch1',
				origin: 'pipeline',
			})
			const created = project.store.createProposal({
				workId: WORK_ID,
				sessionId: session.sessionId,
				actionKind: 'apply_direction',
				targetKind: 'chapter',
				targetId: CHAPTER_ID,
				targetRevision: 1,
				summary: { sceneId: SCENE_ID },
			})
			project.close()

			const reopened = await reopenProject(root)
			const persisted = reopened.store.getProposal(created.proposalId)
			expect(persisted?.status).toBe('pending')

			let executions = 0
			const approved = await reopened.store.approveProposal(
				created.proposalId,
				() => {
					executions += 1
					return 'applied'
				},
			)
			expect(approved).toMatchObject({ ok: true, result: 'applied' })
			expect(executions).toBe(1)
			expect(
				await reopened.store.approveProposal(created.proposalId, () => {
					executions += 1
				}),
			).toMatchObject({ ok: false, reason: 'already_resolved' })
			expect(executions).toBe(1)
		})
	})

	describe('isolated attachments & path containment', () => {
		it('saves, reads, lists, deletes attachments and rejects traversal / symlink escapes', async () => {
			const { project, root } = await createProject('attachments')
			const payload = await createPngBuffer(10, 200, 120)

			const saved = await saveAttachment(project, {
				data: payload,
				filename: 'mood-board.png',
			})
			expect(isAttachmentPath(saved.relativePath)).toBe(true)
			expect(saved.mimeType).toBe('image/png')
			expect(saved.bytes).toBe(payload.length)
			expect(await readAttachment(project, saved.relativePath)).toEqual(payload)
			expect(await listAttachments(project)).toEqual([saved.relativePath])

			await deleteAttachment(project, saved.relativePath)
			expect(await listAttachments(project)).toEqual([])

			expect(isAttachmentPath('../outside.png')).toBe(false)
			expect(isAttachmentPath('/etc/passwd')).toBe(false)

			for (const badPath of [
				'../outside.png',
				'attachments/../outside.png',
				'/etc/passwd',
				'source/original.txt',
			]) {
				let caught: unknown
				try {
					await readAttachment(project, badPath)
				} catch (error) {
					caught = error
				}
				expect(caught).toBeInstanceOf(DomainProjectError)
				expect(['path_escape', 'invalid_attachment']).toContain(
					(caught as DomainProjectError).code,
				)
			}

			const outsideFile = join(scratchDir, 'secret-outside.txt')
			await writeFile(outsideFile, 'do-not-read', 'utf8')
			await mkdir(join(root, 'attachments'), { recursive: true })
			await symlink(outsideFile, join(root, 'attachments', 'escape.png'))

			let symlinkErr: unknown
			try {
				await readAttachment(project, 'attachments/escape.png')
			} catch (error) {
				symlinkErr = error
			}
			expect(symlinkErr).toBeInstanceOf(DomainProjectError)
			expect((symlinkErr as DomainProjectError).code).toBe('path_escape')
		})
	})

	describe('source import parsers', () => {
		it('imports multi-chapter UTF-8 TXT book with stripped chapter notes', async () => {
			const { project } = await createProject('source-import')
			const txtBook = [
				'第一章 初遇',
				'她推开了门。',
				'① 合成脚注，不是正文。',
				'风吹过空屋。',
				'',
				'第二章 重逢',
				'www.example.com',
				'请收藏本书',
				'他站在窗前。',
			].join('\n')

			const result = await importSourceIntoProject(project, {
				format: 'txt',
				bytes: Buffer.from(txtBook, 'utf8'),
				workId: WORK_ID,
				title: 'Imported Novel',
			})

			expect(result.status).toBe('ready')
			if (result.status !== 'ready') return

			expect(result.originalPath).toBe('source/original.txt')
			expect(await project.exists('source/original.txt')).toBe(true)
			expect(result.chapters).toHaveLength(2)

			const ch1 = result.chapters[0]
			const ch2 = result.chapters[1]
			expect(ch1?.noteCount).toBeGreaterThanOrEqual(1)
			expect(ch2?.noteCount).toBeGreaterThanOrEqual(1)

			const ch1Text = (await project.readFile(ch1.textPath)).toString('utf8')
			const ch1Notes = (await project.readFile(ch1.notesPath)).toString('utf8')
			expect(ch1Text).toContain('她推开了门。')
			expect(ch1Text).not.toContain('合成脚注')
			expect(ch1Notes).toContain('合成脚注')
			const ch2Text = (await project.readFile(ch2.textPath)).toString('utf8')
			const ch2Notes = (await project.readFile(ch2.notesPath)).toString('utf8')
			expect(ch2Text).toContain('他站在窗前。')
			expect(ch2Text).not.toContain('www.example.com')
			expect(ch2Notes).toContain('www.example.com')
		})
	})

	describe('series-aware Bible inheritance & work-local overrides', () => {
		it('inherits series/volume/work entries with accurate provenance and writes overrides locally', async () => {
			const { project } = await createProject('bible-inherit')
			const seriesScope: ProjectScope = { level: 'series' }
			const volumeScope: ProjectScope = { level: 'volume', volumeId: VOLUME_ID }
			const workScope: ProjectScope = {
				level: 'work',
				volumeId: VOLUME_ID,
				workId: WORK_ID,
			}

			const seriesAda = makeCharacter('ada', 'Ada', 'black', 'coat')
			const seriesCafe = makeLocation('cafe', 'Old Cafe', 'Quiet corner cafe')
			const volumeCafe = makeLocation(
				'cafe',
				'Old Cafe',
				'Renovated neon corner cafe',
			)

			await project.write(projectFiles.character(seriesScope, 'ada'), {
				formatVersion,
				entries: [seriesAda],
			})
			await project.write(projectFiles.location(seriesScope, 'cafe'), {
				formatVersion,
				entries: [seriesCafe],
			})
			await project.write(projectFiles.location(volumeScope, 'cafe'), {
				formatVersion,
				entries: [volumeCafe],
			})

			const inheritedBefore = await resolveInheritedBible(project, workScope)
			expect(inheritedBefore.character.find((c) => c.id === 'ada')).toEqual(
				seriesAda,
			)
			expect(inheritedBefore.location.find((l) => l.id === 'cafe')).toEqual(
				volumeCafe,
			)
			expect(inheritedBefore.provenance.character.ada).toBe('series')
			expect(inheritedBefore.provenance.location.cafe).toBe('volume')
			const archivistSession = project.store.createSession({
				workId: WORK_ID,
				role: 'archivist',
				anchorKind: 'work',
				anchorId: WORK_ID,
				title: 'Archivist',
				origin: 'pipeline',
			})
			const producerSession = project.store.createSession({
				workId: WORK_ID,
				role: 'producer',
				anchorKind: 'work',
				anchorId: WORK_ID,
				title: 'Producer',
				origin: 'user',
			})

			const drawnSprite = project.store.upsertAsset({
				workId: WORK_ID,
				assetId: 'ada/uniform',
				kind: 'character',
				scopeLevel: 'work',
				scopeId: WORK_ID,
				filePath: `volumes/${VOLUME_ID}/works/${WORK_ID}/assets/ada/uniform.webp`,
				status: 'drawn',
				revision: 1,
			})
			const drawnCg = project.store.upsertAsset({
				workId: WORK_ID,
				assetId: 'cg-01',
				kind: 'cg',
				scopeLevel: 'work',
				scopeId: WORK_ID,
				filePath: `volumes/${VOLUME_ID}/works/${WORK_ID}/assets/cg-01.webp`,
				status: 'drawn',
				revision: 1,
				depicts: { characters: ['ada'], location: 'cafe' },
			})

			const workAda = makeCharacter('ada', 'Ada', 'silver', 'coat')
			const editResult = await saveCharacterOverride(
				project,
				{ volumeId: VOLUME_ID, workId: WORK_ID },
				workAda,
			)

			expect(editResult.scope).toEqual(workScope)
			expect(editResult.staleAssetIds.sort()).toEqual(
				[drawnSprite.assetId, drawnCg.assetId].sort(),
			)
			expect(editResult.workRevision).toBe(2)

			const seriesAfter = await resolveInheritedBible(project, seriesScope)
			expect(
				seriesAfter.character.find((c) => c.id === 'ada')?.appearance?.keyColors
					?.hair,
			).toBe('black')

			const workAfter = await resolveInheritedBible(project, workScope)
			expect(
				workAfter.character.find((c) => c.id === 'ada')?.appearance?.keyColors
					?.hair,
			).toBe('silver')
			expect(workAfter.provenance.character.ada).toBe('work')

			const spriteAfter = project.store.getAsset(WORK_ID, 'ada/uniform')
			const cgAfter = project.store.getAsset(WORK_ID, 'cg-01')
			expect(spriteAfter?.status).toBe('stale')
			expect(spriteAfter?.revision).toBe(2)
			expect(cgAfter?.status).toBe('stale')
			expect(cgAfter?.revision).toBe(2)

			const archivistEntries = project.store.listSessionEntries(
				archivistSession.sessionId,
			)
			const producerEntries = project.store.listSessionEntries(
				producerSession.sessionId,
			)
			expect(
				archivistEntries.some(
					(e) => e.kind === 'sync' && e.content.kind === 'bible_edit',
				),
			).toBe(true)
			expect(
				producerEntries.some(
					(e) => e.kind === 'sync' && e.content.kind === 'bible_edit',
				),
			).toBe(false)

			const timelineResult = await applyManualBibleEdit(project, {
				target: { volumeId: VOLUME_ID, workId: WORK_ID },
				collection: 'timeline',
				entry: {
					id: 'tl-1',
					status: 'confirmed',
					chapterId: CHAPTER_ID,
					event: 'Ada arrives at the cafe',
				},
			})
			expect(timelineResult.workRevision).toBe(3)
			expect(
				(await resolveInheritedBible(project, workScope)).provenance.timeline[
					'tl-1'
				],
			).toBe('work')
		})
	})

	describe('unified asset write channel', () => {
		it('handles painter adopt, local upload WebP conversion, dependent staleness, version restore, and invalid image rejection', async () => {
			const { project } = await createProject('assets-channel')
			const seriesScope: ProjectScope = { level: 'series' }
			const workScope: ProjectScope = {
				level: 'work',
				volumeId: VOLUME_ID,
				workId: WORK_ID,
			}

			await project.write(projectFiles.assetRegistry(seriesScope), {
				formatVersion,
				entries: [
					{
						id: 'ada/uniform',
						type: 'character',
						path: 'assets/ada/uniform.webp',
						status: 'drawn',
						aliases: ['Ada'],
					},
				],
			})
			const seriesRegistryBefore = await readFile(
				join(project.root, projectFiles.assetRegistry(seriesScope).path),
				'utf8',
			)

			const painterSession = project.store.createSession({
				workId: WORK_ID,
				role: 'painter',
				anchorKind: 'character',
				anchorId: 'ada',
				title: 'Painter Ada',
				origin: 'pipeline',
			})
			const producerSession = project.store.createSession({
				workId: WORK_ID,
				role: 'producer',
				anchorKind: 'work',
				anchorId: WORK_ID,
				title: 'Producer',
				origin: 'user',
			})

			const bluePng = await createPngBuffer(30, 80, 220)
			const redPng = await createPngBuffer(220, 40, 60)

			const painterCandidate = await registerPainterCandidate(project, {
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				assetId: 'ada/uniform',
				kind: 'character',
				imageData: bluePng,
				sessionId: painterSession.sessionId,
				promptSummary: 'blue coat sprite',
			})
			const painterAdopted = await adoptFormalAssetCandidate(project, {
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				assetId: 'ada/uniform',
				candidateId: painterCandidate.candidate.candidateId,
			})
			expect(
				getAssetCandidate(project, painterCandidate.candidate.candidateId)
					?.state,
			).toBe('adopted')

			project.store.upsertAsset({
				workId: WORK_ID,
				assetId: 'ada/uniform/smile',
				kind: 'expression',
				scopeLevel: 'work',
				scopeId: WORK_ID,
				baseAssetId: 'ada/uniform',
				filePath: `volumes/${VOLUME_ID}/works/${WORK_ID}/assets/ada/uniform/smile.webp`,
				status: 'drawn',
				revision: 1,
			})
			project.store.upsertAsset({
				workId: WORK_ID,
				assetId: 'ada/uniform/angry',
				kind: 'expression',
				scopeLevel: 'work',
				scopeId: WORK_ID,
				baseAssetId: 'ada/uniform',
				filePath: `volumes/${VOLUME_ID}/works/${WORK_ID}/assets/ada/uniform/angry.webp`,
				status: 'drawn',
				revision: 1,
			})
			project.store.upsertAsset({
				workId: WORK_ID,
				assetId: 'bg-study',
				kind: 'location',
				metadata: { locationId: 'study' },
				scopeLevel: 'work',
				scopeId: WORK_ID,
				filePath: `volumes/${VOLUME_ID}/works/${WORK_ID}/assets/bg-study.webp`,
				status: 'placeholder',
				revision: 1,
			})

			const placeholderCleared = await replaceAssetWithLocalUpload(project, {
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				assetId: 'bg-study',
				kind: 'location',
				imageData: bluePng,
				targetRevision: 1,
				note: 'cleared placeholder',
			})
			expect(placeholderCleared.asset.status).toBe('drawn')
			expect(placeholderCleared.revision).toBe(2)

			const replaced = await replaceAssetWithLocalUpload(project, {
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				assetId: 'ada/uniform',
				kind: 'character',
				imageData: redPng,
				targetRevision: painterAdopted.revision,
				note: 'user upload red coat',
			})

			const activeWorkPath = `volumes/${VOLUME_ID}/works/${WORK_ID}/assets/ada/uniform.webp`
			expect(replaced.asset.status).toBe('drawn')
			expect(replaced.asset.filePath).toBe(activeWorkPath)
			expect(replaced.currentContent).toEqual(replaced.asset.currentContent)
			expect(replaced.currentContent).not.toEqual(painterAdopted.currentContent)
			expect(replaced.revision).toBe(painterAdopted.asset.revision + 1)

			const activeBytes = await project.readFile(activeWorkPath)
			const meta = await sharp(activeBytes).metadata()
			expect(meta.format).toBe('webp')
			expect(meta.width).toBe(16)
			expect(meta.height).toBe(16)

			const resolvedRegistry = await resolveInheritedAssetRegistry(
				project,
				workScope,
			)
			const registryEntry = resolvedRegistry.registry.entries.find(
				(entry) => entry.id === 'ada/uniform',
			)
			expect(registryEntry?.path).toBe(activeWorkPath)
			expect(resolvedRegistry.provenance['ada/uniform']).toBe('work')

			const seriesRegistryAfter = await readFile(
				join(project.root, projectFiles.assetRegistry(seriesScope).path),
				'utf8',
			)
			expect(seriesRegistryAfter).toBe(seriesRegistryBefore)

			expect(replaced.staleDependentAssetIds.sort()).toEqual([
				'ada/uniform/angry',
				'ada/uniform/smile',
			])
			expect(project.store.getAsset(WORK_ID, 'ada/uniform/smile')?.status).toBe(
				'stale',
			)
			expect(
				project.store.getAsset(WORK_ID, 'ada/uniform/smile')?.revision,
			).toBe(2)
			expect(project.store.getAsset(WORK_ID, 'ada/uniform/angry')?.status).toBe(
				'stale',
			)
			expect(
				project.store.getAsset(WORK_ID, 'ada/uniform/angry')?.revision,
			).toBe(2)

			expect(listAssetCandidates(project, WORK_ID, 'ada/uniform')).toEqual([
				expect.objectContaining({
					candidateId: painterCandidate.candidate.candidateId,
					state: 'adopted',
				}),
			])

			const painterSyncs = project.store.listSessionEntries(
				painterSession.sessionId,
			)
			const producerSyncs = project.store.listSessionEntries(
				producerSession.sessionId,
			)
			expect(
				painterSyncs.some(
					(e) => e.kind === 'sync' && e.content.kind === 'asset_replaced',
				),
			).toBe(true)
			expect(
				producerSyncs.some(
					(e) => e.kind === 'sync' && e.content.kind === 'asset_replaced',
				),
			).toBe(false)

			let corruptErr: unknown
			try {
				await replaceAssetWithLocalUpload(project, {
					workId: WORK_ID,
					volumeId: VOLUME_ID,
					assetId: 'ada/uniform',
					kind: 'character',
					imageData: Buffer.from('not-an-image', 'utf8'),
					targetRevision: replaced.revision,
				})
			} catch (error) {
				corruptErr = error
			}
			expect(corruptErr).toBeInstanceOf(DomainAssetError)
			expect((corruptErr as DomainAssetError).code).toBe('invalid_image')
		})
	})

	describe('script domain, concurrency locks & downstream-active detection', () => {
		it('serializes same-key chapter/asset locks while allowing different keys concurrently', async () => {
			const { project } = await createProject('locks')

			const chapterEvents: string[] = []
			const chapterGate = Promise.withResolvers<void>()
			const chapterTaskA = withChapterWriteLock(
				project,
				WORK_ID,
				'ch1',
				async () => {
					chapterEvents.push('ch1-a:enter')
					await chapterGate.promise
					chapterEvents.push('ch1-a:exit')
				},
			)
			const chapterTaskB = withChapterWriteLock(
				project,
				WORK_ID,
				'ch1',
				async () => {
					chapterEvents.push('ch1-b:enter')
					chapterEvents.push('ch1-b:exit')
				},
			)
			await Promise.resolve()
			expect(chapterEvents).toEqual(['ch1-a:enter'])
			chapterGate.resolve()
			await Promise.all([chapterTaskA, chapterTaskB])
			expect(chapterEvents).toEqual([
				'ch1-a:enter',
				'ch1-a:exit',
				'ch1-b:enter',
				'ch1-b:exit',
			])

			const assetEvents: string[] = []
			const assetGate = Promise.withResolvers<void>()
			const assetTaskA = withAssetWriteLock(
				project,
				WORK_ID,
				'ada/uniform',
				async () => {
					assetEvents.push('asset1-a:enter')
					await assetGate.promise
					assetEvents.push('asset1-a:exit')
				},
			)
			const assetTaskB = withAssetWriteLock(
				project,
				WORK_ID,
				'ada/uniform',
				async () => {
					assetEvents.push('asset1-b:enter')
					assetEvents.push('asset1-b:exit')
				},
			)
			await Promise.resolve()
			expect(assetEvents).toEqual(['asset1-a:enter'])
			assetGate.resolve()
			await Promise.all([assetTaskA, assetTaskB])
			expect(assetEvents).toEqual([
				'asset1-a:enter',
				'asset1-a:exit',
				'asset1-b:enter',
				'asset1-b:exit',
			])

			const crossKeyEvents: string[] = []
			const ch1Entered = Promise.withResolvers<void>()
			const releaseCh1 = Promise.withResolvers<void>()
			await Promise.all([
				withChapterWriteLock(project, WORK_ID, 'ch1', async () => {
					crossKeyEvents.push('ch1:enter')
					ch1Entered.resolve()
					await releaseCh1.promise
					crossKeyEvents.push('ch1:exit')
				}),
				withChapterWriteLock(project, WORK_ID, 'ch2', async () => {
					await ch1Entered.promise
					crossKeyEvents.push('ch2:enter')
					releaseCh1.resolve()
					crossKeyEvents.push('ch2:exit')
				}),
			])
			expect(crossKeyEvents.indexOf('ch2:enter')).toBeLessThan(
				crossKeyEvents.indexOf('ch1:exit'),
			)
		})

		it('validates .nvs, bumps revision, enforces expectedRevision, and detects active downstream sessions', async () => {
			const { project } = await createProject('script-save')
			const ref = {
				volumeId: VOLUME_ID,
				workId: WORK_ID,
				chapterId: CHAPTER_ID,
			}

			await project.write(projectFiles.chapter(ref), {
				formatVersion,
				chapterId: CHAPTER_ID,
				title: 'Chapter 1',
				paragraphIds: ['p0001'],
				sceneIds: [],
				cg: [],
			})
			project.store.upsertChapter({
				workId: WORK_ID,
				chapterId: CHAPTER_ID,
				volumeId: VOLUME_ID,
				title: 'Chapter 1',
				seq: 1,
				revision: 1,
			})

			let invalidErr: unknown
			try {
				await saveSceneScript(project, {
					ref,
					sceneId: SCENE_ID,
					source: INVALID_NVS,
				})
			} catch (error) {
				invalidErr = error
			}
			expect(invalidErr).toBeInstanceOf(DomainScriptError)
			expect((invalidErr as DomainScriptError).code).toBe('invalid_script')
			expect(
				(invalidErr as DomainScriptError).diagnostics?.length,
			).toBeGreaterThan(0)

			const producerSession = project.store.createSession({
				workId: WORK_ID,
				role: 'producer',
				anchorKind: 'work',
				anchorId: WORK_ID,
				title: 'Producer',
				origin: 'user',
			})
			const directorSession = project.store.createSession({
				workId: WORK_ID,
				role: 'director',
				anchorKind: 'chapter',
				anchorId: CHAPTER_ID,
				title: 'Director Ch1',
				status: 'running',
				origin: 'pipeline',
			})
			const painterSession = project.store.createSession({
				workId: WORK_ID,
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: CHAPTER_ID,
				title: 'Painter Ch1',
				status: 'running',
				origin: 'pipeline',
			})

			const saved = await saveSceneScript(project, {
				ref,
				sceneId: SCENE_ID,
				source: VALID_NVS,
				expectedRevision: 1,
			})

			expect(saved.revision).toBe(2)
			expect(saved.downstreamConflict.requiresProducerDecision).toBe(true)
			expect(
				saved.downstreamConflict.activeSessions.map((s) => s.role).sort(),
			).toEqual(['director', 'painter'])

			const chapterDoc = await project.read(projectFiles.chapter(ref))
			expect(chapterDoc.sceneIds).toContain(SCENE_ID)
			const readBack = await readSceneScript(project, ref, SCENE_ID)
			expect(readBack.source).toBe(VALID_NVS)
			const chapterScripts = await readChapterScripts(project, ref)
			expect(chapterScripts.scenes).toHaveLength(1)

			const producerSyncs = project.store.listSessionEntries(
				producerSession.sessionId,
			)
			const conflictSync = producerSyncs.find(
				(entry) =>
					entry.kind === 'sync' && entry.content.kind === 'script_saved',
			)
			expect(conflictSync?.content.downstreamConflict).toEqual(
				saved.downstreamConflict,
			)

			let staleErr: unknown
			try {
				await saveSceneScript(project, {
					ref,
					sceneId: SCENE_ID,
					source: VALID_NVS,
					expectedRevision: 1,
				})
			} catch (error) {
				staleErr = error
			}
			expect(staleErr).toBeInstanceOf(DomainScriptError)
			expect((staleErr as DomainScriptError).code).toBe('revision_mismatch')

			project.store.updateSessionStatus(directorSession.sessionId, 'done')
			project.store.updateSessionStatus(painterSession.sessionId, 'idle')

			const savedIdle = await saveSceneScript(project, {
				ref,
				sceneId: SCENE_ID,
				source: `${VALID_NVS}\n: 续写一句。`,
				expectedRevision: 2,
			})
			expect(savedIdle.revision).toBe(3)
			expect(savedIdle.downstreamConflict.requiresProducerDecision).toBe(false)
			expect(savedIdle.downstreamConflict.activeSessions).toEqual([])
		})
	})
})
