import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile } from '@earendil-works/pi-schema'
import {
	defaultWorkSettings,
	formatVersion,
	projectFiles,
	type Series,
	type Work,
} from '@novelive/format/model'
import sharp from 'sharp'
import {
	afterEach,
	assert,
	beforeEach,
	describe,
	expect,
	test,
	vi,
} from 'vitest'
import { installNotifications } from '../../apps/desktop/src/main/notifications'
import {
	inferAttentionRoleFromSnapshot,
	remapLegacyNotificationPath,
	resolveCrewAlertDeepLink,
	resolveSnapshotDeepLink,
} from '../../apps/desktop/src/main/notifications/deep-links'
import {
	CrewStreamBus,
	type CrewTool,
} from '../../packages/creator/src/agent-runtime'
import {
	type CrewAppRuntime,
	type CrewCommandHandlers,
	createCrewAppRuntime,
} from '../../packages/creator/src/app'
import {
	creatorCommandError,
	toCrewCommandError,
} from '../../packages/creator/src/app/command-errors'
import {
	createCreatorRuntime,
	createCrewModelResolver,
} from '../../packages/creator/src/app/host'
import {
	apiKeyMasked,
	createConfigStore,
	parseImportedRegexRules,
	roleModelDefaults,
} from '../../packages/creator/src/config'
import {
	anchorKindSchema,
	anchorKinds,
	commandError,
	commands,
	crewErrorCodes,
	crewRoleSchema,
	crewRoles,
	type EventEnvelope,
	formatAttachmentUrl,
	proposalStatuses,
	proposalStatusSchema,
	ruleRoles,
	sessionOriginSchema,
	sessionOrigins,
	sessionStatuses,
	sessionStatusSchema,
	validatedEvent,
	validateReplacementRegex,
	workStatuses,
	workStatusSchema,
} from '../../packages/creator/src/contract'
import { configUpdateSchema } from '../../packages/creator/src/contract/config-schema'
import {
	createBibleTools,
	createRulesTools,
	createSourceTools,
	listClearedGates,
	type WriterConfigSnapshot,
	type WriterConfigStore,
} from '../../packages/creator/src/crew'
import {
	DomainProject,
	resolveInheritedBible,
} from '../../packages/creator/src/domain'
import { registerInspectionFailure } from '../../packages/creator/src/domain/assets'
import {
	ANCHOR_KINDS,
	CREW_ROLES,
	DOMAIN_SCHEMA_STATEMENTS,
	PROPOSAL_STATUSES,
	SESSION_ORIGINS,
	SESSION_STATUSES,
	WORK_STATUSES,
} from '../../packages/creator/src/domain/project'
import { indexImportedSource } from '../../packages/creator/src/domain/source'
import {
	attachmentResponse,
	noveliveResourceResponse,
} from '../../packages/creator/src/host-runtime/cache'
import { applyReplacements } from '../../packages/creator/src/infra/config'
import { proposalInput, setupGate } from '../fixtures/crew-decisions'
import { createTestCipher } from '../fixtures/test-cipher'

const state = vi.hoisted(() => ({
	listeners: new Map<string, ((event: unknown, input: unknown) => void)[]>(),
	shown: [] as { title: string; body: string; click(): void }[],
	locations: [] as string[],
	errors: [] as unknown[][],
}))

vi.mock('electron', () => ({
	ipcMain: {
		on: (
			channel: string,
			listener: (event: unknown, input: unknown) => void,
		) => {
			const list = state.listeners.get(channel) ?? []
			list.push(listener)
			state.listeners.set(channel, list)
		},
		removeListener: (
			channel: string,
			listener: (event: unknown, input: unknown) => void,
		) => {
			const list = state.listeners.get(channel) ?? []
			state.listeners.set(
				channel,
				list.filter((item) => item !== listener),
			)
		},
	},
	Notification: class {
		static isSupported() {
			return true
		}
		readonly title: string
		readonly body: string
		private handlers = new Map<string, () => void>()
		constructor(options: { title: string; body: string }) {
			this.title = options.title
			this.body = options.body
		}
		once(event: string, handler: () => void) {
			this.handlers.set(event, handler)
		}
		show() {
			state.shown.push({
				title: this.title,
				body: this.body,
				click: () => this.handlers.get('click')?.(),
			})
		}
		close() {}
	},
}))
const WORK_ID = '1b4833c0-f854-4ca4-aec8-eea2752f030a'
const VOLUME_ID = 'v1'
const CHAPTER_ID = 'ch1'

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

function expectNoRawKeys(value: unknown, path = 'root') {
	if (Array.isArray(value)) {
		for (const [index, item] of value.entries())
			expectNoRawKeys(item, `${path}[${index}]`)
		return
	}
	if (value && typeof value === 'object') {
		for (const [key, item] of Object.entries(value)) {
			expect(
				['rawJson', 'rawPayload', 'raw_json', 'raw_payload'].includes(key),
			).toBe(false)
			expectNoRawKeys(item, `${path}.${key}`)
		}
	}
}

async function createPngBase64(
	r: number,
	g: number,
	b: number,
): Promise<string> {
	const buffer = await sharp({
		create: {
			width: 16,
			height: 16,
			channels: 4,
			background: { r, g, b, alpha: 1 },
		},
	})
		.png()
		.toBuffer()
	return buffer.toString('base64')
}

// ---------------------------------------------------------------------------
// Contract v2 surface
// ---------------------------------------------------------------------------

describe('contract v2 command surface', () => {
	test('exposes every crew v2 command family', () => {
		const expected = [
			'crew.overview',
			'crew.start',
			'crew.stop',
			'crew.resume',
			'crew.queue',
			'crew.rules.list',
			'crew.rules.add',
			'crew.rules.update',
			'crew.rules.remove',
			'crew.memberModel.list',
			'crew.memberModel.set',
			'session.list',
			'session.get',
			'session.open',
			'session.send',
			'session.subscribe',
			'session.unsubscribe',
			'session.proposal.resolve',
			'session.attachment.upload',
			'workflow.get',
			'workflow.update',
			'workflow.applyPreset',
			'workflow.chapter.chain',
			'canvas.get',
			'crew.items',
			'crew.item',
			'crew.decision',
			'crew.queue.reorder',
			'workflow.chapter.setPriority',
			'workflow.stage.get',
			'workSettings.get',
			'workSettings.save',
			'bibleAssets.list',
			'bibleAssets.get',
			'bibleAssets.replaceUpload',
			'bibleAssets.adoptCandidate',
		]
		for (const name of expected) {
			expect(
				commands[name as keyof typeof commands],
				`missing command ${name}`,
			).toBeDefined()
		}
	})

	test('contract sources declare zero raw JSON debug fields', async () => {
		const contractDir = join(repoRoot, 'packages/creator/src/contract')
		const entries = await readdir(contractDir)
		const forbidden = /rawJson|rawPayload|raw_json|raw_payload/
		for (const entry of entries.filter((name) => name.endsWith('.ts'))) {
			const source = await readFile(join(contractDir, entry), 'utf8')
			expect(
				forbidden.test(source),
				`${entry} exposes a raw JSON debug field`,
			).toBe(false)
		}
	})

	test('crew error codes are part of the command error union', () => {
		expect(crewErrorCodes).toContain('tool_loop_stall')
		expect(crewErrorCodes).toContain('proposal_conflict')
		expect(crewErrorCodes).toContain('attachment_invalid')
		expect(crewErrorCodes).toContain('role_boundary')
	})
})

describe('validatedEvent crew v2 events', () => {
	test('accepts a well-formed crew.summary event', () => {
		const event = {
			type: 'crew.summary',
			payload: {
				workId: WORK_ID,
				roles: [
					{
						role: 'producer',
						status: 'running',
						activeSessionId: null,
						activeCount: 1,
						pendingConfirmCount: 0,
					},
				],
				updatedAt: 1,
			},
		}
		expect(validatedEvent(event)).toBe(event)
	})

	test('accepts a well-formed session.delta event', () => {
		const event = {
			type: 'session.delta',
			payload: {
				sessionId: 'session-1',
				workId: WORK_ID,
				role: 'writer',
				textDelta: '一段文本',
				updatedAt: 1,
			},
		}
		expect(validatedEvent(event)).toBe(event)
	})

	test('accepts asset.changed with an integer revision', () => {
		const event = {
			type: 'asset.changed',
			payload: {
				workId: WORK_ID,
				assetId: 'ada',
				revision: 3,
				kind: 'character',
				reason: 'uploaded',
			},
		}
		expect(validatedEvent(event)).toBe(event)
	})

	test('accepts chapter.changed carrying chapterRevision', () => {
		const event = {
			type: 'chapter.changed',
			payload: {
				workId: WORK_ID,
				chapterId: CHAPTER_ID,
				revision: 'abc',
				chapterRevision: 2,
				reason: 'edit',
			},
		}
		expect(validatedEvent(event)).toBe(event)
	})

	test('accepts a well-formed crew.alert event', () => {
		const event = {
			type: 'crew.alert',
			payload: {
				workId: WORK_ID,
				kind: 'attention',
				alertId: 'alert-1',
				itemId: 'item-1',
				createdAt: 123,
				summary: '请查看本章',
				route: {
					view: 'session',
					workId: WORK_ID,
					itemId: 'item-1',
					role: 'painter',
				},
				role: 'painter',
				anchorKind: 'chapter',
				anchorId: CHAPTER_ID,
			},
		}
		expect(validatedEvent(event)).toBe(event)
	})

	test('rejects invalid payloads and unknown kinds', () => {
		expect(() =>
			validatedEvent({ type: 'nope.unknown', payload: {} }),
		).toThrow()
		expect(() =>
			validatedEvent({
				type: 'asset.changed',
				payload: {
					workId: WORK_ID,
					assetId: 'ada',
					revision: 'not-an-integer',
					kind: 'character',
					reason: 'uploaded',
				},
			}),
		).toThrow()
		expect(() =>
			validatedEvent({
				type: 'crew.alert',
				payload: { workId: WORK_ID, kind: 'bogus' },
			}),
		).toThrow()
		expect(() =>
			validatedEvent({
				type: 'session.delta',
				payload: {
					sessionId: '',
					workId: WORK_ID,
					role: 'writer',
					updatedAt: 1,
				},
			}),
		).toThrow()
		expect(() =>
			validatedEvent({
				type: 'crew.summary',
				payload: { workId: WORK_ID, roles: 'not-an-array', updatedAt: 1 },
			}),
		).toThrow()
	})
})

describe('公共枚举由契约统一定义', () => {
	function expectConstraint(
		table: string,
		column: string,
		values: readonly string[],
	) {
		const statement = DOMAIN_SCHEMA_STATEMENTS.find((sql) =>
			sql.startsWith(`CREATE TABLE ${table} (`),
		)
		const list = values.map((value) => `'${value}'`).join(', ')
		expect(statement).toContain(`CHECK (${column} IN (${list}))`)
	}

	test.each([
		['session', 'role', CREW_ROLES, crewRoles, crewRoleSchema],
		['session', 'anchor_kind', ANCHOR_KINDS, anchorKinds, anchorKindSchema],
		['work', 'status', WORK_STATUSES, workStatuses, workStatusSchema],
		['session', 'origin', SESSION_ORIGINS, sessionOrigins, sessionOriginSchema],
		[
			'session',
			'status',
			SESSION_STATUSES,
			sessionStatuses,
			sessionStatusSchema,
		],
		[
			'proposal',
			'status',
			PROPOSAL_STATUSES,
			proposalStatuses,
			proposalStatusSchema,
		],
	] as const)(
		'%s.%s：领域、IPC 和建表约束取同一组值',
		(table, column, domain, values, schema) => {
			expect(domain).toBe(values)
			const validator = compile(schema)
			for (const value of values) expect(validator.check(value)).toBe(true)
			expect(validator.check('__invalid__')).toBe(false)
			expectConstraint(table, column, values)
		},
	)

	test('用量只接受七职，规则额外接受全体角色', () => {
		expectConstraint('usage', 'role', crewRoles)
		expect(ruleRoles).toEqual([...crewRoles, 'all'])
		expectConstraint('role_rule', 'role', ruleRoles)
	})
})

test('应用层映射业务异常后，命令错误能按原文穿过 IPC', () => {
	const error = creatorCommandError({
		name: 'DomainScriptError',
		code: 'revision_mismatch',
		message: '内容已更新',
	})
	expect(error).toEqual({ code: 'stale_revision', message: '内容已更新' })
	expect(commandError.check(error)).toBe(true)
	expect(
		creatorCommandError({ name: 'DomainAssetError', code: 'file_missing' }),
	).toEqual({
		code: 'not_found',
		message: '找不到相关内容，请刷新后重试。',
	})
})

test('配置校验保留已有可选字段，编剧输出只按序执行有效且启用的替换', () => {
	const patch = compile(configUpdateSchema)
	expect(patch.check({ models: { fast: { maxOutputTokens: null } } })).toBe(
		true,
	)
	expect(patch.check({ models: { fast: { maxOutputTokens: 0 } } })).toBe(false)
	expect(validateReplacementRegex('[')).toContain('Invalid regular expression')
	expect(validateReplacementRegex('(书)')).toBeNull()
	expect(
		applyReplacements('书书', [
			{ find: '(书)', replace: '新$1' },
			{ find: '书', enabled: false, replace: '旧' },
			{ find: '[', replace: '错' },
			{ find: '', replace: '空' },
			{ find: '新书', flags: '', replace: '初版' },
		]),
	).toBe('初版新书')
})

test('契约入口不再暴露外部正则转换', async () => {
	expect(
		await import('../../packages/creator/src/contract'),
	).not.toHaveProperty('parseImportedRegexRules')
})

test('配置导入只转换 SillyTavern 显示规则，保留命中、禁用状态与跳过计数', () => {
	const regex_scripts = [
		{
			scriptName: ' 标记 ',
			findRegex: '/book/gi',
			replaceString: '「{{match}}」',
			placement: [2],
		},
		{ findRegex: 'book', replaceString: '隐藏', disabled: true },
		{ findRegex: 'book', promptOnly: true },
		{ findRegex: 'book', placement: [1] },
		{ findRegex: '[' },
	]
	const result = parseImportedRegexRules(
		JSON.stringify({ data: { extensions: { regex_scripts } } }),
	)
	expect(result).toEqual({
		ok: true,
		rules: [
			{ name: '标记', find: 'book', flags: 'gi', replace: '「$&」' },
			{ find: 'book', flags: 'g', replace: '隐藏', enabled: false },
		],
		skippedContext: 2,
		skippedInvalid: 1,
	})
	if (!result.ok) throw new Error(result.error)
	expect(applyReplacements('Book book', result.rules)).toBe('「Book」 「book」')
})

test('普通替换保留原文，导入失败明确区分格式与 JSON 错误', () => {
	expect(
		parseImportedRegexRules('{"find":"文","replace":"{{match}}"}'),
	).toEqual({
		ok: true,
		rules: [{ find: '文', flags: 'g', replace: '{{match}}' }],
		skippedContext: 0,
		skippedInvalid: 0,
	})
	expect(parseImportedRegexRules('{')).toEqual({
		ok: false,
		error: 'invalid_json',
	})
	expect(parseImportedRegexRules('{}')).toEqual({
		ok: false,
		error: 'unrecognized_format',
	})
})

describe('toCrewCommandError sanitization', () => {
	const rawLeakPatterns =
		/ENOENT|SQLITE_|ECONNREFUSED|ETIMEDOUT|TypeError|ReferenceError|^\s+at\s+/m

	test('never leaks raw filesystem error codes', () => {
		const error = Object.assign(
			new Error("ENOENT: no such file or directory, open '/tmp/x/secret.json'"),
			{ code: 'ENOENT' },
		)
		const mapped = toCrewCommandError(error)
		expect(mapped.code).toBe('internal')
		expect(mapped.message).not.toMatch(rawLeakPatterns)
		expect(mapped.message.length).toBeGreaterThan(0)
	})

	test('never leaks sqlite or network error codes', () => {
		for (const raw of [
			'SQLITE_CONSTRAINT_UNIQUE: column work_id is not unique',
			'connect ECONNREFUSED 127.0.0.1:443',
			'TypeError: Cannot read properties of undefined',
		]) {
			const mapped = toCrewCommandError(new Error(raw))
			expect(mapped.message).not.toMatch(rawLeakPatterns)
			expect(mapped.message).not.toContain(raw)
		}
	})

	test('strips stack trace lines from surfaced messages', () => {
		const error = new Error('读取文件失败，请重试。')
		error.stack =
			'Error: 读取文件失败，请重试。\n    at Object.open (fs.js:1:1)\n    at foo (bar.ts:2:2)'
		const mapped = toCrewCommandError(error)
		expect(mapped.message).not.toMatch(/at\s+\S+\s+\(/)
	})

	test('maps agent runtime error shapes to their command codes', () => {
		const runtimeError = {
			name: 'AgentRuntimeError',
			structured: {
				code: 'tool_loop_stall',
				message: '工具循环卡死，已中止。',
			},
			message: '工具循环卡死，已中止。',
		}
		const mapped = toCrewCommandError(runtimeError)
		expect(mapped.code).toBe('tool_loop_stall')
		expect(mapped.message).toContain('卡死')

		expect(
			toCrewCommandError({
				name: 'AgentRuntimeError',
				structured: { code: 'insufficient_balance' },
			}).code,
		).toBe('insufficient_balance')
		expect(
			toCrewCommandError({
				name: 'AgentRuntimeError',
				structured: { code: 'network_error' },
			}).code,
		).toBe('network')
	})

	test('maps role boundary errors with a localized role label', () => {
		const mapped = toCrewCommandError({
			name: 'RoleBoundaryError',
			role: 'painter',
		})
		expect(mapped.code).toBe('role_boundary')
		expect(mapped.message).toContain('画师')
	})

	test('maps domain project errors onto stable command codes', () => {
		expect(
			toCrewCommandError({
				name: 'DomainProjectError',
				code: 'invalid_attachment',
				message: '附件路径无效',
			}).code,
		).toBe('attachment_invalid')
		expect(
			toCrewCommandError({
				name: 'DomainProjectError',
				code: 'conflict',
				message: '提案冲突',
			}).code,
		).toBe('proposal_conflict')
	})

	test('falls back to a localized sentence for non-CJK noise', () => {
		const mapped = toCrewCommandError(new Error('zxqvqkwjkenotype'))
		expect(mapped.code).toBe('internal')
		expect(/[一-鿿]/.test(mapped.message)).toBe(true)
		expect(mapped.message).not.toContain('zxqvqkwjkeno')
	})

	test('drops embedded JSON blobs from messages', () => {
		const mapped = toCrewCommandError(
			new Error('保存失败：{"secret": "token", "nested": [1, 2, 3]} 请重试'),
		)
		expect(mapped.message).not.toContain('"secret"')
		expect(mapped.message).not.toContain('[1, 2, 3]')
	})
})

describe('formatAttachmentUrl', () => {
	test('builds a contained novelive attachment url', () => {
		const url = formatAttachmentUrl(WORK_ID, 'attachments/abc.png')
		expect(url).toBe(`novelive://attachment/${WORK_ID}/abc.png`)
	})

	test('strips leading slashes and attachments prefix', () => {
		expect(formatAttachmentUrl(WORK_ID, '/attachments/a/b.webp')).toBe(
			`novelive://attachment/${WORK_ID}/a/b.webp`,
		)
	})

	test('rejects traversal and invalid work ids', () => {
		expect(() => formatAttachmentUrl(WORK_ID, '../escape.png')).toThrow()
		expect(() => formatAttachmentUrl(WORK_ID, 'a/../../escape.png')).toThrow()
		expect(() => formatAttachmentUrl('..', 'a.png')).toThrow()
		expect(() => formatAttachmentUrl('a/b', 'a.png')).toThrow()
		expect(() => formatAttachmentUrl(WORK_ID, '')).toThrow()
	})
})

// ---------------------------------------------------------------------------
// Attachment custom resource protocol
// ---------------------------------------------------------------------------

describe('attachment resource protocol', () => {
	let directory: string
	let projectDir: string
	let attachmentsRoot: string
	let outside: string

	beforeEach(async () => {
		directory = await mkdtemp(join(tmpdir(), 'novelive-attachment-proto-'))
		projectDir = join(directory, 'project')
		attachmentsRoot = join(projectDir, 'attachments')
		outside = join(directory, 'outside')
		await mkdir(attachmentsRoot, { recursive: true })
		await mkdir(outside)
		await writeFile(join(attachmentsRoot, 'inside.png'), 'inside-bytes')
		await writeFile(join(outside, 'secret.png'), 'outside-bytes')
		await writeFile(join(projectDir, 'project.db'), 'db-bytes')
	})

	afterEach(async () => {
		await rm(directory, { recursive: true, force: true })
	})

	const resolveProjectDir = async (workId: string) =>
		workId === WORK_ID ? projectDir : null
	const url = (path: string) => `novelive://attachment/${WORK_ID}/${path}`

	test('serves a valid image inside attachments with hardened headers', async () => {
		const response = await attachmentResponse(
			resolveProjectDir,
			url('inside.png'),
		)
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toBe('image/png')
		expect(response.headers.get('x-content-type-options')).toBe('nosniff')
		expect(response.headers.get('content-security-policy')).toBe(
			"default-src 'none'",
		)
		expect(await response.text()).toBe('inside-bytes')
	})

	test('answers 403 for lexical traversal in the attachment path', async () => {
		const traversal = await attachmentResponse(
			resolveProjectDir,
			url(encodeURIComponent('../outside/secret.png')),
		)
		expect(traversal.status).toBe(403)
		const dotted = await attachmentResponse(
			resolveProjectDir,
			`novelive://attachment/${WORK_ID}/../project.db`,
		)
		expect([403, 404]).toContain(dotted.status)
		expect(dotted.status).not.toBe(200)
	})

	test('answers 403 for a traversal workId', async () => {
		for (const badWorkId of ['..', '%2E%2E', 'a/b', 'a\\b']) {
			const response = await attachmentResponse(
				resolveProjectDir,
				`novelive://attachment/${badWorkId}/inside.png`,
			)
			expect([403, 404]).toContain(response.status)
		}
	})

	test('answers 403 for a symlink escaping the attachments root', async () => {
		await symlink(
			join(outside, 'secret.png'),
			join(attachmentsRoot, 'escape.png'),
		)
		const response = await attachmentResponse(
			resolveProjectDir,
			url('escape.png'),
		)
		expect(response.status).toBe(403)
	})

	test('answers 403 for a dangling external symlink', async () => {
		await symlink(
			join(outside, 'not-yet.png'),
			join(attachmentsRoot, 'dangling.png'),
		)
		const response = await attachmentResponse(
			resolveProjectDir,
			url('dangling.png'),
		)
		expect(response.status).toBe(403)
	})

	test('answers 403 when attachments directory itself is a symlink escaping projectDir', async () => {
		await rm(attachmentsRoot, { recursive: true, force: true })
		await symlink(outside, attachmentsRoot)
		const response = await attachmentResponse(
			resolveProjectDir,
			url('secret.png'),
		)
		expect(response.status).toBe(403)
	})

	test('never serves non-attachment project files', async () => {
		for (const candidate of ['../project.db', 'project.db']) {
			const response = await attachmentResponse(
				resolveProjectDir,
				url(encodeURIComponent(candidate)),
			)
			expect(response.status).not.toBe(200)
		}
	})

	test('answers 404 for unknown workIds, missing files and unsupported extensions', async () => {
		const unknownWork = await attachmentResponse(
			resolveProjectDir,
			'novelive://attachment/00000000-0000-4000-8000-000000000000/inside.png',
		)
		expect(unknownWork.status).toBe(404)

		const missing = await attachmentResponse(
			resolveProjectDir,
			url('missing.png'),
		)
		expect(missing.status).toBe(404)

		await writeFile(join(attachmentsRoot, 'notes.txt'), 'text')
		const unsupported = await attachmentResponse(
			resolveProjectDir,
			url('notes.txt'),
		)
		expect(unsupported.status).toBe(404)
	})

	test('noveliveResourceResponse routes cache and attachment hosts', async () => {
		const cacheRoot = join(directory, 'cache')
		await mkdir(cacheRoot)
		await writeFile(join(cacheRoot, 'entry.png'), 'cache-bytes')
		const responder = (target: string) =>
			noveliveResourceResponse({ cacheRoot, resolveProjectDir }, target)

		const cacheHit = await responder('novelive://cache/entry.png')
		expect(cacheHit.status).toBe(200)

		const attachmentHit = await responder(url('inside.png'))
		expect(attachmentHit.status).toBe(200)

		const unknownHost = await responder('novelive://other/inside.png')
		expect(unknownHost.status).toBe(404)
	})
})

// ---------------------------------------------------------------------------
// Crew app runtime command routing against a real temp DomainProject
// ---------------------------------------------------------------------------

describe('crew app runtime command routing', () => {
	let scratchDir: string
	let projectRoot: string
	let cacheDir: string
	let runtime: CrewAppRuntime | undefined
	let handlers: CrewCommandHandlers
	let events: EventEnvelope['event'][]

	const baseSeries: Series = {
		formatVersion,
		seriesId: 'contract-test-series',
		title: 'Contract Test Series',
		volumeIds: [VOLUME_ID],
	}

	function workDoc(): Work {
		return {
			formatVersion,
			workId: WORK_ID,
			title: 'Contract Test Work',
			chapterIds: [CHAPTER_ID],
			version: 1,
			minReaderVersion: 1,
			appVersion: '0.0.0-test',
			language: 'zh-CN',
			settings: defaultWorkSettings(),
		}
	}

	async function seedProject() {
		const project = await DomainProject.create(projectRoot, baseSeries)
		try {
			await project.write(projectFiles.volume(VOLUME_ID), {
				formatVersion,
				volumeId: VOLUME_ID,
				title: 'Volume 1',
				workIds: [WORK_ID],
			})
			await project.write(projectFiles.work(VOLUME_ID, WORK_ID), workDoc())
			project.store.upsertWork({
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				title: 'Contract Test Work',
			})
			project.store.upsertChapter({
				workId: WORK_ID,
				chapterId: CHAPTER_ID,
				volumeId: VOLUME_ID,
				title: '第一章',
				seq: 1,
				status: 'pending',
				published: false,
			})
		} finally {
			project.close()
		}
	}

	async function seedProposal(options: {
		proposalId: string
		actionKind: string
		targetKind: 'work' | 'chapter' | 'asset' | 'bible' | 'workflow' | 'rule'
		targetId: string
	}) {
		const project = await DomainProject.open(projectRoot)
		try {
			const session =
				project.store.findSessionByAnchor(
					WORK_ID,
					'producer',
					'work',
					WORK_ID,
				) ??
				project.store.createSession({
					workId: WORK_ID,
					role: 'producer',
					anchorKind: 'work',
					anchorId: WORK_ID,
					title: '制片主线',
					origin: 'user',
				})
			project.store.createProposal({
				proposalId: options.proposalId,
				workId: WORK_ID,
				sessionId: session.sessionId,
				actionKind: options.actionKind,
				targetKind: options.targetKind,
				targetId: options.targetId,
				targetRevision:
					project.store.getChapter(WORK_ID, options.targetId)?.revision ?? 0,
				summary: {
					title: `提案 ${options.proposalId}`,
					summary: '测试提案摘要',
				},
			})
		} finally {
			project.close()
		}
	}

	async function call<K extends keyof typeof handlers>(
		name: K,
		input: Parameters<(typeof handlers)[K]>[0],
	): Promise<Awaited<ReturnType<(typeof handlers)[K]>>> {
		return (await handlers[name](
			input as never,
			new AbortController().signal,
		)) as never
	}

	async function callError<K extends keyof typeof handlers>(
		name: K,
		input: Parameters<(typeof handlers)[K]>[0],
	): Promise<{ code: string; message: string }> {
		try {
			await call(name, input)
		} catch (error) {
			return error as { code: string; message: string }
		}
		throw new Error(`expected ${String(name)} to fail`)
	}

	beforeEach(async () => {
		scratchDir = await mkdtemp(join(tmpdir(), 'novelive-crew-app-'))
		projectRoot = join(scratchDir, 'project')
		cacheDir = join(scratchDir, 'cache')
		await mkdir(cacheDir, { recursive: true })
		await seedProject()
		events = []
		runtime = createCrewAppRuntime({
			cacheDir,
			resolveProjectDir: async (workId) =>
				workId === WORK_ID ? projectRoot : null,
			publishEvent: (envelope) => {
				events.push(envelope.event)
			},
		})
		handlers = runtime.getHandlers()
	})

	afterEach(async () => {
		if (runtime) {
			await runtime.shutdown()
			runtime = undefined
		}
		await rm(scratchDir, { recursive: true, force: true })
	})

	test('crew.overview returns a schema-valid overview free of raw keys', async () => {
		const overview = await call('crew.overview', { workId: WORK_ID })
		expect(overview.workId).toBe(WORK_ID)
		expect(overview.title).toBe('Contract Test Work')
		expect(overview.roles.length).toBe(7)
		expect(overview.totals.total).toBe(1)
		expect(
			(await call('crew.chapters', { workId: WORK_ID })).rows,
		).toHaveLength(1)
		expect(compile(commands['crew.overview'].output).check(overview)).toBe(true)
		expectNoRawKeys(JSON.parse(JSON.stringify(overview)))
	})

	test('unknown work ids surface a not_found command error without raw internals', async () => {
		const error = await callError('crew.overview', {
			workId: '00000000-0000-4000-8000-000000000000',
		})
		expect(error.code).toBe('not_found')
		expect(error.message).not.toMatch(/ENOENT|SQLITE_|TypeError/)
	})

	test('crew.rules add/list/update/remove round trip', async () => {
		const added = await call('crew.rules.add', {
			workId: WORK_ID,
			role: 'writer',
			text: '编剧规则：保持人物口吻一致',
		})
		expect(added.rule.text).toBe('编剧规则：保持人物口吻一致')
		expect(added.rule.enabled).toBe(true)
		expect(compile(commands['crew.rules.add'].output).check(added)).toBe(true)

		const listed = await call('crew.rules.list', {
			workId: WORK_ID,
			role: 'writer',
		})
		expect(listed.rules.some((rule) => rule.ruleId === added.rule.ruleId)).toBe(
			true,
		)

		const updated = await call('crew.rules.update', {
			workId: WORK_ID,
			ruleId: added.rule.ruleId,
			text: '编剧规则：更新后的文本',
		})
		expect(updated.rule.text).toBe('编剧规则：更新后的文本')

		const toggled = await call('crew.rules.update', {
			workId: WORK_ID,
			ruleId: added.rule.ruleId,
			enabled: false,
		})
		expect(toggled.rule.enabled).toBe(false)

		const removed = await call('crew.rules.remove', {
			workId: WORK_ID,
			ruleId: added.rule.ruleId,
		})
		expect(removed.removed).toBe(true)
		const after = await call('crew.rules.list', { workId: WORK_ID })
		expect(after.rules.some((rule) => rule.ruleId === added.rule.ruleId)).toBe(
			false,
		)
	})

	test('crew.memberModel set/list round trip with painterVariant override', async () => {
		const set = await call('crew.memberModel.set', {
			workId: WORK_ID,
			role: 'painterVariant',
			binding: 'fast',
		})
		expect(set.binding.role).toBe('painterVariant')
		expect(set.binding.overridden).toBe(true)
		expect(set.bindings.length).toBe(8)

		const listed = await call('crew.memberModel.list', { workId: WORK_ID })
		const roles = listed.bindings.map((binding) => binding.role)
		expect(roles).toEqual([
			'producer',
			'archivist',
			'writer',
			'reviewer',
			'director',
			'painter',
			'art_supervisor',
			'painterVariant',
		])
		const variant = listed.bindings.find(
			(binding) => binding.role === 'painterVariant',
		)
		expect(variant?.binding).toBe('fast')

		const cleared = await call('crew.memberModel.set', {
			workId: WORK_ID,
			role: 'painterVariant',
			binding: null,
		})
		expect(cleared.binding.overridden).toBe(false)
	})

	test('crew.start/queue/stop route through the scheduler', async () => {
		const started = await call('crew.start', {
			workId: WORK_ID,
			autoStart: false,
		})
		expect(started.queued).toBe(true)
		expect(
			started.queue.entries.some((entry) => entry.workId === WORK_ID),
		).toBe(true)

		const queue = await call('crew.queue', {})
		expect(queue.entries.some((entry) => entry.workId === WORK_ID)).toBe(true)

		const stopped = await call('crew.stop', { workId: WORK_ID })
		expect(stopped.workStatus).toBe('paused')
		expect(compile(commands['crew.stop'].output).check(stopped)).toBe(true)
	})

	test('session.open dedupes anchored sessions and enforces role anchors', async () => {
		const opened = await call('session.open', {
			workId: WORK_ID,
			role: 'producer',
			anchorKind: 'work',
			anchorId: WORK_ID,
		})
		expect(opened.created).toBe(true)
		expect(compile(commands['session.open'].output).check(opened)).toBe(true)

		const reopened = await call('session.open', {
			workId: WORK_ID,
			role: 'producer',
			anchorKind: 'work',
			anchorId: WORK_ID,
		})
		expect(reopened.created).toBe(false)
		expect(reopened.session.sessionId).toBe(opened.session.sessionId)

		const boundary = await callError('session.open', {
			workId: WORK_ID,
			role: 'writer',
			anchorKind: 'work',
			anchorId: WORK_ID,
		})
		expect(boundary.code).toBe('role_boundary')
		expect(boundary.message).toContain('编剧')
	})

	test('session.send persists a queued user entry readable via session.get', async () => {
		const opened = await call('session.open', {
			workId: WORK_ID,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: CHAPTER_ID,
		})
		const sent = await call('session.send', {
			workId: WORK_ID,
			sessionId: opened.session.sessionId,
			text: '请把第二场改得更克制一些。',
		})
		expect(sent.mode).toBe('queued')
		expect(compile(commands['session.send'].output).check(sent)).toBe(true)

		const fetched = await call('session.get', {
			workId: WORK_ID,
			sessionId: opened.session.sessionId,
		})
		expect(
			fetched.entries.some(
				(entry) =>
					entry.kind === 'message' &&
					entry.text === '请把第二场改得更克制一些。',
			),
		).toBe(true)
		expect(compile(commands['session.get'].output).check(fetched)).toBe(true)
		expectNoRawKeys(JSON.parse(JSON.stringify(fetched)))

		const listed = await call('session.list', {
			workId: WORK_ID,
			role: 'writer',
		})
		expect(
			listed.sessions.some(
				(session) => session.sessionId === opened.session.sessionId,
			),
		).toBe(true)
	})

	test('session.subscribe/unsubscribe isolate stream delivery per session', async () => {
		const first = await call('session.open', {
			workId: WORK_ID,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: CHAPTER_ID,
		})
		const second = await call('session.open', {
			workId: WORK_ID,
			role: 'reviewer',
			anchorKind: 'chapter',
			anchorId: CHAPTER_ID,
		})
		const subscribed = await call('session.subscribe', {
			workId: WORK_ID,
			sessionId: first.session.sessionId,
		})
		expect(subscribed.subscribed).toBe(true)
		const unsubscribed = await call('session.unsubscribe', {
			workId: WORK_ID,
			sessionId: first.session.sessionId,
		})
		expect(unsubscribed.unsubscribed).toBe(true)

		// Re-subscribing a different session must not affect the first one's
		// isolated subscription state: the reviewer session subscribes cleanly.
		const reviewerSub = await call('session.subscribe', {
			workId: WORK_ID,
			sessionId: second.session.sessionId,
		})
		expect(reviewerSub.subscribed).toBe(true)
		expect(reviewerSub.sessionId).toBe(second.session.sessionId)
		expect(reviewerSub.sessionId).not.toBe(first.session.sessionId)
	})

	test('stream bus drops deltas for unsubscribed sessions and delivers subscribed ones', async () => {
		const bus = new CrewStreamBus({ deltaIntervalMs: 5, summaryIntervalMs: 5 })
		const received: string[] = []
		bus.subscribeSession('session-a', (delta) => {
			received.push(delta.sessionId)
		})
		bus.publishSessionDelta({
			sessionId: 'session-b',
			workId: WORK_ID,
			role: 'writer',
			textDelta: 'unsubscribed noise',
			updatedAt: 1,
		})
		bus.publishSessionDelta({
			sessionId: 'session-a',
			workId: WORK_ID,
			role: 'writer',
			textDelta: 'subscribed text',
			updatedAt: 2,
		})
		bus.flushNow()
		expect(received).toEqual(['session-a'])
		bus.dispose()
	})

	test('session.attachment.upload writes inside attachments and returns a novelive url', async () => {
		const dataBase64 = await createPngBase64(10, 20, 30)
		const uploaded = await call('session.attachment.upload', {
			workId: WORK_ID,
			filename: 'reference.png',
			mimeType: 'image/png',
			dataBase64,
		})
		expect(uploaded.url.startsWith(`novelive://attachment/${WORK_ID}/`)).toBe(
			true,
		)
		expect(uploaded.relativePath.startsWith('attachments/')).toBe(true)
		expect(
			compile(commands['session.attachment.upload'].output).check(uploaded),
		).toBe(true)

		const onDisk = await readFile(join(projectRoot, uploaded.relativePath))
		expect(onDisk.length).toBe(uploaded.bytes)

		// The returned URL round-trips through the custom resource protocol.
		const served = await attachmentResponse(
			async (workId) => (workId === WORK_ID ? projectRoot : null),
			uploaded.url,
		)
		expect(served.status).toBe(200)

		// .novelive export exclusion contract: attachment files live only under attachments/.
		expect(uploaded.relativePath.split('/')[0]).toBe('attachments')
	})

	test('session.attachment.upload rejects traversal filenames', async () => {
		const dataBase64 = await createPngBase64(1, 2, 3)
		const error = await callError('session.attachment.upload', {
			workId: WORK_ID,
			filename: '../escape.png',
			dataBase64,
		})
		expect(error.code).toBe('attachment_invalid')
	})

	test('workflow get/update/applyPreset round trip and chapter.chain', async () => {
		const initial = await call('workflow.get', { workId: WORK_ID })
		expect(initial.workId).toBe(WORK_ID)
		expect(initial.steps.length).toBeGreaterThan(0)
		expect(compile(commands['workflow.get'].output).check(initial)).toBe(true)

		const updated = await call('workflow.update', {
			workId: WORK_ID,
			scopeKind: 'work',
			steps: [
				{ stepId: 'write', role: 'writer', enabled: true, gate: 'manual' },
				{ stepId: 'review', role: 'reviewer', enabled: false, gate: 'auto' },
			],
		})
		const writeStep = updated.steps.find((step) => step.stepId === 'write')
		expect(writeStep?.gate).toBe('manual')
		const reviewStep = updated.steps.find((step) => step.stepId === 'review')
		expect(reviewStep?.enabled).toBe(false)

		const preset = await call('workflow.applyPreset', {
			workId: WORK_ID,
			preset: 'full_auto',
		})
		expect(preset.preset).toBe('full_auto')
		expect(preset.steps.every((step) => step.gate === 'auto')).toBe(true)

		const chain = await call('workflow.chapter.chain', {
			workId: WORK_ID,
			chapterId: CHAPTER_ID,
		})
		expect(chain.chapterId).toBe(CHAPTER_ID)
		expect(chain.writer).toBeNull()
		expect(
			compile(commands['workflow.chapter.chain'].output).check(chain),
		).toBe(true)
	})

	test('canvas.get tracks the proposal receipt', async () => {
		const before = await call('canvas.get', {
			workId: WORK_ID,
			kind: 'outline',
		})
		expect(before.confirmed).toBe(false)
		expect(before.items.length).toBe(1)
		expect(compile(commands['canvas.get'].output).check(before)).toBe(true)

		await call(
			'session.proposal.resolve',
			await setupGate(projectRoot, WORK_ID, 'outline'),
		)
		const confirmed = await call('canvas.get', {
			workId: WORK_ID,
			kind: 'outline',
		})
		expect(confirmed.confirmed).toBe(true)
	})

	test('workSettings get/save round trip with stale_revision rejection', async () => {
		const initial = await call('workSettings.get', { workId: WORK_ID })
		expect(initial.settings.adaptation).toBe('balanced')
		expect(initial.revision.length).toBeGreaterThan(0)
		expect(compile(commands['workSettings.get'].output).check(initial)).toBe(
			true,
		)

		const saved = await call('workSettings.save', {
			workId: WORK_ID,
			revision: initial.revision,
			patch: {
				adaptation: 'faithful',
				outputResolution: '4K',
				requirements: '严格忠实原作',
			},
		})
		expect(saved.settings.adaptation).toBe('faithful')
		expect(saved.settings.outputResolution).toBe('4K')
		expect(saved.revision).not.toBe(initial.revision)

		const stale = await callError('workSettings.save', {
			workId: WORK_ID,
			revision: initial.revision,
			patch: { adaptation: 'condensed' },
		})
		expect(stale.code).toBe('stale_revision')

		const reread = await call('workSettings.get', { workId: WORK_ID })
		expect(reread.settings.adaptation).toBe('faithful')
		expect(reread.revision).toBe(saved.revision)
	})

	test('bibleAssets replaceUpload emits asset.changed with incremented revisions', async () => {
		const firstUpload = await call('bibleAssets.replaceUpload', {
			workId: WORK_ID,
			assetId: 'cafe',
			anchorId: 'cafe',
			targetRevision: 0,
			kind: 'location',
			filename: 'cafe.png',
			dataBase64: await createPngBase64(200, 100, 50),
		})
		if (!('asset' in firstUpload))
			throw new Error('应写入正式图，不能只返回认领回执。')
		expect(firstUpload.asset.assetId).toBe('cafe')
		expect(firstUpload.asset.revision).toBeGreaterThanOrEqual(1)
		expect(
			compile(commands['bibleAssets.replaceUpload'].output).check(firstUpload),
		).toBe(true)
		expectNoRawKeys(JSON.parse(JSON.stringify(firstUpload)))

		const firstRevision = firstUpload.asset.revision
		const secondUpload = await call('bibleAssets.replaceUpload', {
			workId: WORK_ID,
			assetId: 'cafe',
			targetRevision: firstRevision,
			dataBase64: await createPngBase64(50, 100, 200),
		})
		if (!('asset' in secondUpload))
			throw new Error('应写入正式图，不能只返回认领回执。')
		expect(secondUpload.asset.revision).toBeGreaterThan(firstRevision)

		const assetEvents = events.flatMap((entry) =>
			entry.type === 'asset.changed' ? [entry.payload] : [],
		)
		expect(assetEvents.length).toBeGreaterThanOrEqual(2)
		for (const payload of assetEvents) {
			expect(Number.isInteger(payload.revision)).toBe(true)
			expect(payload.assetId).toBe('cafe')
		}
		expect(assetEvents.map((payload) => payload.reason)).toContain('uploaded')

		// Every emitted event must pass the transport validator.
		for (const entry of events) {
			expect(() => validatedEvent(entry)).not.toThrow()
		}

		const fetched = await call('bibleAssets.get', {
			workId: WORK_ID,
			assetId: 'cafe',
		})
		if (!fetched.asset) throw new Error('未取到刚上传的正式图。')
		expect(fetched.asset.currentContent).toEqual(secondUpload.currentContent)
		expect(fetched.asset.currentContent).not.toEqual(firstUpload.currentContent)

		const listed = await call('bibleAssets.list', { workId: WORK_ID })
		expect(listed.assets.some((asset) => asset.assetId === 'cafe')).toBe(true)
		expect(compile(commands['bibleAssets.list'].output).check(listed)).toBe(
			true,
		)
	})

	test('session.proposal.resolve uses the first decision once and rejects conflicting choices', async () => {
		await seedProposal({
			proposalId: 'proposal-approve',
			actionKind: 'generic_confirm',
			targetKind: 'chapter',
			targetId: CHAPTER_ID,
		})
		const choice = await proposalInput(projectRoot, WORK_ID, 'proposal-approve')
		const approved = await call('session.proposal.resolve', choice)
		expect(approved.proposal.status).toBe('executed')
		const duplicate = await call('session.proposal.resolve', choice)
		expect(duplicate.receipt).toEqual(approved.receipt)
		expect(
			(
				await callError('session.proposal.resolve', {
					...choice,
					decision: 'reject',
				})
			).code,
		).toBe('proposal_conflict')
		await seedProposal({
			proposalId: 'proposal-reject',
			actionKind: 'generic_confirm',
			targetKind: 'chapter',
			targetId: CHAPTER_ID,
		})
		const reject = {
			...(await proposalInput(projectRoot, WORK_ID, 'proposal-reject')),
			decision: 'reject' as const,
			reason: '不需要',
		}
		const rejected = await call('session.proposal.resolve', reject)
		expect(rejected.proposal.status).toBe('rejected')
		expect((await call('session.proposal.resolve', reject)).receipt).toEqual(
			rejected.receipt,
		)
		expect(
			(
				await callError('session.proposal.resolve', {
					...reject,
					decision: 'approve',
				})
			).code,
		).toBe('proposal_conflict')
	})
	test('workflow.gate_approve requires the current part, with no second command', async () => {
		expect(Object.hasOwn(commands, ['canvas', 'confirm'].join('.'))).toBe(false)
		const resolved = await call(
			'session.proposal.resolve',
			await setupGate(projectRoot, WORK_ID, 'ch1_playtest'),
		)
		expect(resolved.proposal.status).toBe('approved')
		const queueAfter = await call('crew.queue', {})
		expect(queueAfter.entries.some((e) => e.workId === WORK_ID)).toBe(true)
		const outline = await setupGate(projectRoot, WORK_ID, 'outline')
		await call('session.proposal.resolve', outline)
		expect(
			(await call('canvas.get', { workId: WORK_ID, kind: 'outline' }))
				.confirmed,
		).toBe(true)
		const check = await DomainProject.open(projectRoot)
		try {
			expect(listClearedGates(check, WORK_ID).has('ch1_playtest')).toBe(true)
			expect(check.store.getProposal(outline.proposalId)?.status).toBe(
				'approved',
			)
			expect(check.store.listProposals(WORK_ID, { status: 'pending' })).toEqual(
				[],
			)
		} finally {
			check.close()
		}
	})
	test('art.desensitize approval resets asset to pending, saves desensitized guidance, and re-enqueues unless stopped', async () => {
		const project = await DomainProject.open(projectRoot)
		let sessionId = ''
		try {
			const session =
				project.store.findSessionByAnchor(
					WORK_ID,
					'producer',
					'work',
					WORK_ID,
				) ??
				project.store.createSession({
					workId: WORK_ID,
					role: 'producer',
					anchorKind: 'work',
					anchorId: WORK_ID,
					title: '制片主线',
					origin: 'user',
				})
			sessionId = session.sessionId
			project.store.upsertAsset({
				workId: WORK_ID,
				assetId: 'alice/uniform/neutral',
				kind: 'character',
				scopeLevel: 'work',
				scopeId: WORK_ID,
				filePath: 'assets/alice_uniform_neutral.webp',
				status: 'needs_attention',
				revision: 2,
				metadata: {
					description: '原视觉描述',
					promptSummary: '原提示词摘要',
				},
			})
			registerInspectionFailure(project, {
				workId: WORK_ID,
				sessionId,
				assetId: 'alice/uniform/neutral',
				visual: '原视觉描述',
				reason: '避免触发合规拦截',
				attemptId: 'attempt-prop-desensitize-run',
				planRevision: 'visual-v1',
			})
			project.store.createProposal({
				proposalId: 'prop-desensitize-run',
				workId: WORK_ID,
				sessionId,
				actionKind: 'art.desensitize',
				targetKind: 'asset',
				targetId: 'alice/uniform/neutral',
				targetRevision: 2,
				summary: {
					title: '确认降敏调整「alice/uniform/neutral」',
					summary: '避免触发合规拦截',
					payload: {
						failedAttemptId: 'attempt-prop-desensitize-run',
						planRevision: 'visual-v1',
						assetId: 'alice/uniform/neutral',
						reason: '避免触发合规拦截',
						originalVisual: '原视觉描述',
						proposedVisual: '改用剪影与柔和光线构图',
					},
				},
			})
		} finally {
			project.close()
		}

		const resolved = await call('session.proposal.resolve', {
			...(await proposalInput(projectRoot, WORK_ID, 'prop-desensitize-run')),
			selection: {
				assetId: 'alice/uniform/neutral',
				failedAttemptId: 'attempt-prop-desensitize-run',
				planRevision: 'visual-v1',
			},
		})
		expect(['approved', 'executed']).toContain(resolved.proposal.status)

		const queueAfter = await call('crew.queue', {})
		expect(queueAfter.entries.some((entry) => entry.workId === WORK_ID)).toBe(
			true,
		)

		const check1 = await DomainProject.open(projectRoot)
		try {
			const updatedAsset = check1.store.getAsset(
				WORK_ID,
				'alice/uniform/neutral',
			)
			expect(updatedAsset?.status).toBe('pending')
			expect(updatedAsset?.revision).toBe(3)
			expect(updatedAsset?.metadata.description).toBe('改用剪影与柔和光线构图')
			expect(updatedAsset?.metadata.promptSummary).toBe(
				'改用剪影与柔和光线构图',
			)
			expect(updatedAsset?.metadata.desensitizedGuidance).toBe(
				'改用剪影与柔和光线构图',
			)
		} finally {
			check1.close()
		}

		// When manually stopped, art.desensitize approval must not auto-start/re-enqueue.
		await call('crew.stop', { workId: WORK_ID, reason: '手动暂停' })
		const project2 = await DomainProject.open(projectRoot)
		try {
			project2.store.updateAssetStatus(
				WORK_ID,
				'alice/uniform/neutral',
				'needs_attention',
			)
			registerInspectionFailure(project2, {
				workId: WORK_ID,
				sessionId,
				assetId: 'alice/uniform/neutral',
				visual: '原视觉描述',
				reason: '避免触发合规拦截',
				attemptId: 'attempt-prop-desensitize-stopped',
				planRevision: 'visual-v1',
			})
			project2.store.createProposal({
				proposalId: 'prop-desensitize-stopped',
				workId: WORK_ID,
				sessionId,
				actionKind: 'art.desensitize',
				targetKind: 'asset',
				targetId: 'alice/uniform/neutral',
				targetRevision: 3,
				summary: {
					title: '确认降敏调整「alice/uniform/neutral」',
					summary: '再次调整',
					payload: {
						failedAttemptId: 'attempt-prop-desensitize-stopped',
						planRevision: 'visual-v1',
						assetId: 'alice/uniform/neutral',
						proposedVisual: '纯背景意象构图',
					},
				},
			})
		} finally {
			project2.close()
		}

		await call('session.proposal.resolve', {
			...(await proposalInput(
				projectRoot,
				WORK_ID,
				'prop-desensitize-stopped',
			)),
			selection: {
				assetId: 'alice/uniform/neutral',
				failedAttemptId: 'attempt-prop-desensitize-stopped',
				planRevision: 'visual-v1',
			},
		})
		const queueStopped = await call('crew.queue', {})
		const entry = queueStopped.entries.find((e) => e.workId === WORK_ID)
		expect(entry?.state).toBe('paused')
	})

	test('archives presentation-only changes on Bible, conflict resolution, chapter editing and illustration screening cards', async () => {
		const project = await DomainProject.open(projectRoot)
		let sessionId = ''
		try {
			const session = project.store.createSession({
				workId: WORK_ID,
				role: 'archivist',
				anchorKind: 'bible',
				anchorId: WORK_ID,
				title: '资料员设定会话',
				origin: 'user',
			})
			sessionId = session.sessionId
			await project.writeFile(
				projectFiles.chapterText(CHAPTER_ID),
				'第一段内容。\n\n第二段内容。\n\n第三段内容。\n',
			)
			await project.writeFile(projectFiles.chapterNotes(CHAPTER_ID), '注释1\n')
			await project.write(
				projectFiles.chapter({
					volumeId: VOLUME_ID,
					workId: WORK_ID,
					chapterId: CHAPTER_ID,
				}),
				{
					formatVersion,
					chapterId: CHAPTER_ID,
					title: '第一章',
					sceneIds: [],
					paragraphIds: ['p0001', 'p0002', 'p0003'],
					cg: [],
				},
			)
			await project.writeFile(
				'source/imports/illustrations/illu-1.png',
				Buffer.from(await createPngBase64(11, 22, 33), 'base64'),
			)

			type GenericTool = {
				name: string
				execute: (
					toolCallId: string,
					params: Record<string, unknown>,
				) => Promise<{ details?: unknown; isError?: boolean }>
			}
			const allTools = [
				...createBibleTools({
					project,
					workId: WORK_ID,
					volumeId: VOLUME_ID,
					sessionId,
					role: 'archivist',
				}),
				...createSourceTools({
					project,
					workId: WORK_ID,
					volumeId: VOLUME_ID,
					sessionId,
					role: 'archivist',
				}),
			] as unknown as GenericTool[]
			const execTool = async (
				name: string,
				toolCallId: string,
				params: Record<string, unknown>,
			): Promise<{ proposalId: string; isError?: boolean }> => {
				const found = allTools.find((tool) => tool.name === name)
				if (!found) {
					throw new Error(`Missing tool ${name}`)
				}
				const res = await found.execute(toolCallId, params)
				const details = res.details
				if (
					!details ||
					typeof details !== 'object' ||
					!('proposalId' in details) ||
					typeof details.proposalId !== 'string'
				) {
					throw new Error(`Missing proposalId in ${name} result`)
				}
				const committed = project.store.getProposal(details.proposalId)
				expect(committed?.status).toBe('executed')
				const entry = project.store
					.listSessionEntries(sessionId)
					.find((item) => item.entryId === committed?.entryId)
				expect(entry?.content.card).toMatchObject({
					change: {
						kind: 'text',
						before: expect.any(String),
						after: expect.any(String),
					},
				})
				expect(entry?.content.card).not.toHaveProperty('actions')
				return {
					proposalId: details.proposalId,
					isError: res.isError,
				}
			}

			const bwNew = await execTool('bible_write', 'bw-new', {
				collection: 'character',
				entry: {
					id: 'alice',
					name: '爱丽丝',
					identity: '女主角',
					appearance: {
						description: '银发少女',
						anchorFeatures: ['银发', '蓝瞳'],
						keyColors: { hair: 'silver', eyes: 'blue', clothing: 'navy' },
					},
				},
			})
			expect(bwNew.isError).not.toBe(true)
			const afterNew = await resolveInheritedBible(project, {
				level: 'work',
				volumeId: VOLUME_ID,
				workId: WORK_ID,
			})
			expect(afterNew.character.find((c) => c.id === 'alice')).toMatchObject({
				name: '爱丽丝',
			})
			const bwSeed = await execTool('bible_write', 'bw-seed', {
				collection: 'glossary',
				entry: {
					id: 'term-1',
					original: 'Starlight',
					written: '星光',
					category: 'concept',
					note: '旧译',
				},
			})
			const bwUpdate = await execTool('bible_write', 'bw-upd', {
				collection: 'glossary',
				entry: {
					id: 'term-1',
					original: 'Starlight',
					written: '星辉',
					category: 'concept',
					note: '新译',
				},
			})
			expect(bwSeed.proposalId).not.toBe(bwUpdate.proposalId)
			const changes = (
				await call('session.get', { workId: WORK_ID, sessionId })
			).entries.flatMap((e) =>
				e.card?.cardId === bwUpdate.proposalId ? [e.card.change] : [],
			)
			expect(changes).toEqual([
				{
					kind: 'text',
					before: expect.stringContaining('旧译'),
					after: expect.stringContaining('新译'),
				},
			])
			const afterUpdate = await resolveInheritedBible(project, {
				level: 'work',
				volumeId: VOLUME_ID,
				workId: WORK_ID,
			})
			expect(afterUpdate.glossary.find((g) => g.id === 'term-1')?.written).toBe(
				'星辉',
			)
			const outlineWrite = await execTool('bible_write', 'bw-outline', {
				collection: 'outline',
				entry: {
					overview: '第一卷大纲概览',
					summary: '第一卷摘要',
				},
			})
			expect(outlineWrite.isError).not.toBe(true)
			expect(
				(await project.readOptional(projectFiles.skeleton(VOLUME_ID)))
					?.overview,
			).toBe('第一卷大纲概览')
			const bwConflictSeed = await execTool('bible_write', 'bw-conflict-seed', {
				collection: 'location',
				entry: {
					id: 'cafe',
					name: '旧咖啡馆',
					description: '红砖小店',
					status: 'candidate',
					conflict: '红砖小店 vs 石砌咖啡馆',
				},
			})
			expect(bwConflictSeed.isError).not.toBe(true)
			const conflictRes = await execTool('bible_resolve_conflict', 'brc-1', {
				collection: 'location',
				entryId: 'cafe',
				resolution: 'adopt_incoming',
				incomingEntry: {
					id: 'cafe',
					name: '新咖啡馆',
					description: '石砌咖啡馆',
				},
				reason: '以后续章节为准',
			})
			expect(conflictRes.isError).not.toBe(true)
			const resolvedAfter = await resolveInheritedBible(project, {
				level: 'work',
				volumeId: VOLUME_ID,
				workId: WORK_ID,
			})
			const cafeAfter = resolvedAfter.location.find((l) => l.id === 'cafe')
			expect(cafeAfter?.name).toBe('新咖啡馆')
			expect(cafeAfter?.status).toBe('confirmed')
			expect(cafeAfter?.conflict).toBeUndefined()
			indexImportedSource(
				project.database,
				[
					{
						workId: WORK_ID,
						volumeId: VOLUME_ID,
						chapters: [
							{
								chapterId: CHAPTER_ID,
								title: '第一章',
								paragraphs: [
									'第一段内容。',
									'第二段内容。',
									'第三段内容。',
								].map((text, i) => ({ id: `p000${i + 1}`, text })),
							},
						],
					},
				],
				[
					{
						id: 'illu-1',
						cachePath: 'source/imports/illustrations/illu-1.png',
						volume: 0,
						chapter: 0,
					},
				],
			)
			const splitRes = await execTool('source_edit_volumes', 'sev-split', {
				action: 'split_chapter',
				chapterId: CHAPTER_ID,
				splitBeforeParagraphId: 'p0002',
				newChapterId: 'ch2',
				newChapterTitle: '第二章',
			})
			expect(splitRes.isError).not.toBe(true)
			expect(project.store.listChapters(WORK_ID)).toHaveLength(2)
			expect(
				(await project.readFile(projectFiles.chapterText('ch2'))).toString(
					'utf8',
				),
			).toContain('第三段内容')
			const renameRes = await execTool('source_edit_volumes', 'sev-rename', {
				action: 'rename_chapter',
				chapterId: CHAPTER_ID,
				title: '改名后第一章',
			})
			expect(renameRes.isError).not.toBe(true)
			expect(project.store.getChapter(WORK_ID, CHAPTER_ID)?.title).toBe(
				'改名后第一章',
			)
			const screen = allTools.find(
				(tool) => tool.name === 'source_screen_illustrations',
			) as CrewTool
			screen.onModelInput?.(true, [])
			const page = await screen.execute('ssi-list', { action: 'list' })
			screen.onModelInput?.(true, [
				{ toolCallId: 'ssi-list', content: page.content },
			])
			const screenRes = await execTool('source_screen_illustrations', 'ssi-1', {
				action: 'assign',
				illustrationId: 'illu-1',
				category: 'character',
				subjects: [{ id: 'alice' }],
			})
			expect(screenRes.isError).not.toBe(true)
			const screeningJson = JSON.parse(
				(
					await project.readFile(
						`volumes/${VOLUME_ID}/works/${WORK_ID}/illustrations-screening.json`,
					)
				).toString('utf8'),
			) as { entries: Record<string, unknown> }
			expect(screeningJson.entries['illu-1']).toMatchObject({
				decision: 'keep',
			})
		} finally {
			project.close()
		}
	})

	test('writer.config.write records changed fields without exposing unrelated settings or executable actions', async () => {
		let writerCfgState: WriterConfigSnapshot = {
			style: '克制细腻',
			constraints: '不得剧透',
			replacements: [],
		}
		const writerConfigStore: WriterConfigStore = {
			read: () => ({
				...writerCfgState,
				replacements: [...writerCfgState.replacements],
			}),
			update: (change, options) => {
				options?.signal?.throwIfAborted()
				const updated = change(writerCfgState)
				options?.onCommit?.(writerCfgState)
				writerCfgState = updated
				return updated
			},
		}
		const cfgRuntime = createCrewAppRuntime({
			cacheDir,
			resolveProjectDir: async (id) => (id === WORK_ID ? projectRoot : null),
			publishEvent: () => {},
			toolContextFactory: ({ project, workId, volumeId }) => ({
				project,
				workId,
				volumeId,
				writerConfigStore,
			}),
		})
		const cfgHandlers = cfgRuntime.getHandlers()
		try {
			const project = await DomainProject.open(projectRoot)
			let propId = ''
			let cfgSessionId = ''
			try {
				const session = project.store.createSession({
					workId: WORK_ID,
					role: 'writer',
					anchorKind: 'chapter',
					anchorId: CHAPTER_ID,
					title: '编剧会话',
					origin: 'user',
				})
				const tools = createRulesTools({
					project,
					workId: WORK_ID,
					role: 'writer',
					sessionId: session.sessionId,
					writerConfigStore,
				})
				const writeTool = tools.find((t) => t.name === 'writer_config_write')
				const res = await writeTool?.execute('wc-1', {
					style: '冷峻凌厉',
					constraints: '短句为主',
				})
				const details = res?.details
				if (
					!details ||
					typeof details !== 'object' ||
					!('proposalId' in details) ||
					typeof details.proposalId !== 'string'
				) {
					throw new Error('Missing proposalId in writer_config_write result')
				}
				propId = details.proposalId
				cfgSessionId = session.sessionId
				expect(writerCfgState.style).toBe('冷峻凌厉')
			} finally {
				project.close()
			}

			const detail = await cfgHandlers['session.get'](
				{ workId: WORK_ID, sessionId: cfgSessionId },
				new AbortController().signal,
			)
			const card = detail.entries.find((e) => e.card?.cardId === propId)?.card
			expect(card?.change).toMatchObject({
				kind: 'text',
				before: expect.stringContaining('克制细腻'),
				after: expect.stringContaining('冷峻凌厉'),
			})
			expect(card?.change?.before).not.toContain('0.7')
			expect(card?.actions ?? []).toEqual([])
			expect(writerCfgState.constraints).toBe('短句为主')
		} finally {
			await cfgRuntime.shutdown()
		}
	})

	test('session.get extracts preview from top-level text_ref message content', async () => {
		const opened = await call('session.open', {
			workId: WORK_ID,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: CHAPTER_ID,
		})
		const project = await DomainProject.open(projectRoot)
		try {
			project.store.appendSessionEntry({
				sessionId: opened.session.sessionId,
				kind: 'message',
				actor: 'user',
				content: {
					format: 'pi-message-v1',
					message: {
						role: 'user',
						content: {
							type: 'text_ref',
							attachmentPath: 'chat/text-ref.txt',
							charLength: 10000,
							preview: '超长输入摘要预览',
						},
					},
				},
			})
		} finally {
			project.close()
		}
		const detail = await call('session.get', {
			workId: WORK_ID,
			sessionId: opened.session.sessionId,
		})
		expect(
			detail.entries.some(
				(entry) =>
					entry.messageRole === 'user' && entry.text === '超长输入摘要预览',
			),
		).toBe(true)
	})

	test('session.get validates tool-result entries against the output schema', async () => {
		const opened = await call('session.open', {
			workId: WORK_ID,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: CHAPTER_ID,
		})
		const project = await DomainProject.open(projectRoot)
		try {
			project.store.appendSessionEntry({
				sessionId: opened.session.sessionId,
				kind: 'message',
				actor: 'tool',
				content: {
					format: 'pi-message-v1',
					message: {
						role: 'toolResult',
						toolName: 'source_read',
						toolCallId: 'call-1',
						content: [{ type: 'text', text: '章节内容' }],
						isError: false,
						timestamp: Date.now(),
					},
				},
			})
		} finally {
			project.close()
		}
		const detail = await call('session.get', {
			workId: WORK_ID,
			sessionId: opened.session.sessionId,
		})
		expect(compile(commands['session.get'].output).check(detail)).toBe(true)
	})

	test('multi-work scheduler isolates projects and keeps Work B functional after evicting Work A', async () => {
		const workB = '2c5944d1-0965-4db5-bfd9-ffb3863f141b'
		const chapterB = 'ch-b-1'
		const projectRootB = join(scratchDir, 'project-b')
		const projectBSeed = await DomainProject.create(projectRootB, baseSeries)
		try {
			await projectBSeed.write(projectFiles.volume(VOLUME_ID), {
				formatVersion,
				volumeId: VOLUME_ID,
				title: 'Volume B',
				workIds: [workB],
			})
			await projectBSeed.write(projectFiles.work(VOLUME_ID, workB), {
				...workDoc(),
				workId: workB,
				title: 'Work B',
				chapterIds: [chapterB],
			})
			projectBSeed.store.upsertWork({
				workId: workB,
				volumeId: VOLUME_ID,
				title: 'Work B',
			})
			projectBSeed.store.upsertChapter({
				workId: workB,
				chapterId: chapterB,
				volumeId: VOLUME_ID,
				title: 'Work B Ch 1',
				seq: 1,
				status: 'pending',
				published: false,
			})
		} finally {
			projectBSeed.close()
		}

		const multiRuntime = createCrewAppRuntime({
			cacheDir,
			resolveProjectDir: async (id) => {
				if (id === WORK_ID) return projectRoot
				if (id === workB) return projectRootB
				return null
			},
			publishEvent: (envelope) => {
				events.push(envelope.event)
			},
		})
		const multiHandlers = multiRuntime.getHandlers()
		const callMulti = async <K extends keyof typeof multiHandlers>(
			name: K,
			input: Parameters<(typeof multiHandlers)[K]>[0],
		): Promise<Awaited<ReturnType<(typeof multiHandlers)[K]>>> =>
			(await multiHandlers[name](
				input as never,
				new AbortController().signal,
			)) as never

		try {
			// Work A initializes the shared scheduler first.
			await callMulti('crew.start', { workId: WORK_ID, autoStart: false })

			// Work B enqueues and confirms a gate; must write to Work B's DB, never Work A's.
			await callMulti('crew.start', { workId: workB, autoStart: false })
			await callMulti(
				'session.proposal.resolve',
				await setupGate(projectRootB, workB, 'bible'),
			)

			const checkA1 = await DomainProject.open(projectRoot)
			const checkB1 = await DomainProject.open(projectRootB)
			try {
				expect(listClearedGates(checkA1, workB).has('bible')).toBe(false)
				expect(listClearedGates(checkA1, WORK_ID).has('bible')).toBe(false)
				expect(listClearedGates(checkB1, workB).has('bible')).toBe(true)
			} finally {
				checkA1.close()
				checkB1.close()
			}

			// Evict Work A (closes the initial seedProject); Work B stays open and functional.
			await multiRuntime.evictWork(WORK_ID)
			await callMulti(
				'session.proposal.resolve',
				await setupGate(projectRootB, workB, 'outline'),
			)

			const checkB2 = await DomainProject.open(projectRootB)
			try {
				expect(listClearedGates(checkB2, workB).has('outline')).toBe(true)
			} finally {
				checkB2.close()
			}
		} finally {
			await multiRuntime.shutdown()
		}
	})
	test('evictWork removes the work from crew.queue and recycles a stale scheduler bound to a closed project', async () => {
		const workB = '2c5944d1-0965-4db5-bfd9-ffb3863f141b'
		const chapterB = 'ch-b-1'
		const projectRootB = join(scratchDir, 'project-b')
		const projectBSeed = await DomainProject.create(projectRootB, baseSeries)
		try {
			await projectBSeed.write(projectFiles.volume(VOLUME_ID), {
				formatVersion,
				volumeId: VOLUME_ID,
				title: 'Volume B',
				workIds: [workB],
			})
			await projectBSeed.write(projectFiles.work(VOLUME_ID, workB), {
				...workDoc(),
				workId: workB,
				title: 'Work B',
				chapterIds: [chapterB],
			})
			projectBSeed.store.upsertWork({
				workId: workB,
				volumeId: VOLUME_ID,
				title: 'Work B',
			})
			projectBSeed.store.upsertChapter({
				workId: workB,
				chapterId: chapterB,
				volumeId: VOLUME_ID,
				title: 'Work B Ch 1',
				seq: 1,
				status: 'pending',
				published: false,
			})
		} finally {
			projectBSeed.close()
		}

		const multiRuntime = createCrewAppRuntime({
			cacheDir,
			resolveProjectDir: async (id) => {
				if (id === WORK_ID) return projectRoot
				if (id === workB) return projectRootB
				return null
			},
			publishEvent: (envelope) => {
				events.push(envelope.event)
			},
		})
		const multiHandlers = multiRuntime.getHandlers()
		const callMulti = async <K extends keyof typeof multiHandlers>(
			name: K,
			input: Parameters<(typeof multiHandlers)[K]>[0],
		): Promise<Awaited<ReturnType<(typeof multiHandlers)[K]>>> =>
			(await multiHandlers[name](
				input as never,
				new AbortController().signal,
			)) as never

		try {
			// Work A creates the scheduler (bound to Work A's project); Work B joins the queue.
			await callMulti('crew.start', { workId: WORK_ID, autoStart: false })
			await callMulti('crew.start', { workId: workB, autoStart: false })

			const before = await callMulti('crew.queue', {})
			expect(before.entries.some((entry) => entry.workId === WORK_ID)).toBe(
				true,
			)
			expect(before.entries.some((entry) => entry.workId === workB)).toBe(true)

			// Evicting Work A must remove it from the queue (no dangling 'paused' entry),
			// while Work B remains queued on the still-live scheduler.
			await multiRuntime.evictWork(WORK_ID)
			const afterEvictA = await callMulti('crew.queue', {})
			expect(
				afterEvictA.entries.some((entry) => entry.workId === WORK_ID),
			).toBe(false)
			expect(afterEvictA.entries.some((entry) => entry.workId === workB)).toBe(
				true,
			)

			// Evicting Work B empties the queue; the scheduler (bound to Work A's
			// now-closed project) must be recycled.
			await multiRuntime.evictWork(workB)
			const afterEvictB = await callMulti('crew.queue', {})
			expect(afterEvictB.entries.length).toBe(0)

			// Starting Work A again must recreate the scheduler against a live
			// DomainProject — never touching the closed DB of the evicted project.
			const restarted = await callMulti('crew.start', {
				workId: WORK_ID,
				autoStart: false,
			})
			expect(restarted.queued).toBe(true)
			expect(
				restarted.queue.entries.some((entry) => entry.workId === WORK_ID),
			).toBe(true)

			// The recreated scheduler serves live reads/writes on Work A's fresh project.
			const overview = await callMulti('crew.overview', { workId: WORK_ID })
			expect(overview.workId).toBe(WORK_ID)
			await callMulti(
				'session.proposal.resolve',
				await setupGate(projectRoot, WORK_ID, 'bible'),
			)
			const checkA = await DomainProject.open(projectRoot)
			try {
				expect(listClearedGates(checkA, WORK_ID).has('bible')).toBe(true)
			} finally {
				checkA.close()
			}
		} finally {
			await multiRuntime.shutdown()
		}
	})
})

// ---------------------------------------------------------------------------
// Desktop notification deep-link remapping
// ---------------------------------------------------------------------------

describe('notification deep-link remapping', () => {
	test('confirm and attention links preserve the actual owner, anchor, card and proposal', () => {
		for (const kind of ['confirm', 'attention'] as const) {
			const route = {
				workId: WORK_ID,
				view: 'session',
				itemId: 'i1',
				role: 'writer' as const,
				sessionId: 'sess-1',
				cardId: 'card-9',
				proposalId: 'prop-2',
				anchorKind: 'chapter' as const,
				anchorId: CHAPTER_ID,
			}
			const link = resolveCrewAlertDeepLink({
				workId: WORK_ID,
				kind,
				alertId: 'a1',
				itemId: 'i1',
				createdAt: 1,
				summary: '校对',
				route,
			})
			const url = new URL(link, 'https://offline.invalid')
			expect(url.pathname).toBe(`/work/${WORK_ID}/crew`)
			expect(Object.fromEntries(url.searchParams)).toMatchObject({
				role: 'writer',
				session: 'sess-1',
				card: 'card-9',
				proposal: 'prop-2',
				anchor: 'chapter:' + CHAPTER_ID,
				alert: 'a1',
				item: 'i1',
			})
			const target = url.searchParams.get('target')
			assert.isNotNull(target, '制作组深链应携带完整目标')
			expect(JSON.parse(target)).toEqual(route)
		}
	})
	test('chapter-ready and work-done links target player with distinct chapter targets', () => {
		for (const kind of ['chapter_ready', 'work_done'] as const) {
			const route = {
				view: 'play',
				workId: WORK_ID,
				...(kind === 'chapter_ready' ? { chapterId: CHAPTER_ID } : {}),
			}
			const link = resolveCrewAlertDeepLink({
				kind,
				workId: WORK_ID,
				alertId: 'a2',
				createdAt: 2,
				route,
				summary: '已就绪',
			})
			const url = new URL(link, 'https://offline.invalid')
			expect(url.pathname).toBe(`/work/${WORK_ID}/play`)
			expect(url.searchParams.get('chapter')).toBe(
				kind === 'chapter_ready' ? CHAPTER_ID : null,
			)
			const target = url.searchParams.get('target')
			assert.isNotNull(target, '游玩深链应携带完整目标')
			expect(JSON.parse(target)).toEqual(route)
		}
	})

	test('snapshot deep links never produce legacy routes', () => {
		expect(resolveSnapshotDeepLink('confirm', WORK_ID)).toBe(
			`/work/${WORK_ID}/crew?role=producer&card=confirm`,
		)
		expect(
			resolveSnapshotDeepLink('attention', WORK_ID, {
				role: 'reviewer',
				anchorKind: 'chapter',
				anchorId: CHAPTER_ID,
			}),
		).toBe(`/work/${WORK_ID}/crew?role=reviewer&anchor=chapter:${CHAPTER_ID}`)
		expect(resolveSnapshotDeepLink('done', WORK_ID)).toBe(
			`/work/${WORK_ID}/play`,
		)
		expect(
			resolveSnapshotDeepLink('chapter', WORK_ID, { chapterId: CHAPTER_ID }),
		).toBe(`/work/${WORK_ID}/play?chapter=${CHAPTER_ID}`)
		for (const kind of ['confirm', 'attention', 'done', 'chapter'] as const) {
			const link = resolveSnapshotDeepLink(kind, WORK_ID)
			expect(link).not.toMatch(/\/(confirm|production|visual)([/?#]|$)/)
		}
	})

	test('inferAttentionRoleFromSnapshot routes art failures to the painter', () => {
		const base = {
			workId: WORK_ID,
			phase: 'production',
			status: 'running',
			chapters: [],
			visual: null,
			spend: {
				inputTokens: 0,
				outputTokens: 0,
				images: 0,
				referenceCostUsd: null,
			},
		} as never
		const chapter = {
			chapterId: CHAPTER_ID,
			status: 'producing',
			step: 'draw',
			issue: { kind: 'placeholder', detail: 'x' },
		} as never
		expect(inferAttentionRoleFromSnapshot(base, chapter)).toEqual({
			role: 'painter',
			anchorKind: 'chapter',
			anchorId: CHAPTER_ID,
		})
		const reviewChapter = {
			chapterId: CHAPTER_ID,
			status: 'producing',
			step: 'review',
		} as never
		expect(inferAttentionRoleFromSnapshot(base, reviewChapter).role).toBe(
			'reviewer',
		)
		expect(inferAttentionRoleFromSnapshot(base).role).toBe('archivist')
		expect(inferAttentionRoleFromSnapshot(base).anchorKind).toBe('import')
	})

	test('remapLegacyNotificationPath rewrites dead routes only', () => {
		expect(remapLegacyNotificationPath(`/work/${WORK_ID}/confirm`)).toBe(
			`/work/${WORK_ID}/crew?role=producer&card=confirm`,
		)
		expect(remapLegacyNotificationPath(`/work/${WORK_ID}/production`)).toBe(
			`/work/${WORK_ID}/crew?role=producer`,
		)
		expect(remapLegacyNotificationPath(`/work/${WORK_ID}/visual`)).toBe(
			`/work/${WORK_ID}/crew?role=painter`,
		)
		expect(remapLegacyNotificationPath(`/work/${WORK_ID}/visual?x=1`)).toBe(
			`/work/${WORK_ID}/crew?role=painter`,
		)
		// Current routes pass through untouched.
		expect(
			remapLegacyNotificationPath(`/work/${WORK_ID}/crew?role=painter`),
		).toBe(`/work/${WORK_ID}/crew?role=painter`)
		expect(remapLegacyNotificationPath(`/work/${WORK_ID}/play`)).toBe(
			`/work/${WORK_ID}/play`,
		)
	})
})

describe('installNotifications crew alerts', () => {
	const webContents = {
		send: (channel: string, path: string) => {
			if (channel === 'novelive:locate') state.locations.push(path)
		},
	}

	function emitCrewAlert(input: unknown) {
		for (const listener of state.listeners.get('novelive:crew-alert') ?? [])
			listener({ sender: webContents }, input)
	}

	beforeEach(() => {
		state.listeners.clear()
		state.shown.length = 0
		state.locations.length = 0
		state.errors.length = 0
	})

	test('delivers confirm crew alerts with the producer deep link on click', async () => {
		const win = { webContents, isFocused: () => true }
		const uninstall = installNotifications(
			() => win as never,
			() => {},
		)
		emitCrewAlert({
			type: 'crew.alert',
			payload: {
				workId: WORK_ID,
				kind: 'confirm',
				proposalId: 'prop-7',
				itemId: 'i7',
				alertId: 'a7',
				createdAt: 7,
				route: {
					workId: WORK_ID,
					view: 'session',
					itemId: 'i7',
					proposalId: 'prop-7',
					role: 'producer',
				},
				summary: '批量重画 12 张图',
			},
		})
		expect(state.shown.length).toBe(1)
		state.shown[0]?.click()
		const url = new URL(state.locations[0], 'https://offline.invalid')
		expect(url.pathname).toBe(`/work/${WORK_ID}/crew`)
		expect(Object.fromEntries(url.searchParams)).toMatchObject({
			role: 'producer',
			proposal: 'prop-7',
			item: 'i7',
			alert: 'a7',
		})
		uninstall()
	})

	test('drops invalid crew.alert payloads with a logged error', async () => {
		const win = { webContents, isFocused: () => true }
		const uninstall = installNotifications(
			() => win as never,
			() => {},
		)
		const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
			state.errors.push(args)
		})
		try {
			emitCrewAlert({
				type: 'crew.alert',
				payload: { workId: WORK_ID, kind: 'not-a-kind' },
			})
			expect(state.shown).toEqual([])
			expect(spy).toHaveBeenCalled()
		} finally {
			spy.mockRestore()
		}
		uninstall()
	})

	test('routes chapter-ready alerts to the player deep link', async () => {
		const win = { webContents, isFocused: () => false }
		const uninstall = installNotifications(
			() => win as never,
			() => {},
		)
		emitCrewAlert({
			type: 'crew.alert',
			payload: {
				workId: WORK_ID,
				kind: 'chapter_ready',
				chapterId: CHAPTER_ID,
				chapterTitle: '第一章',
				alertId: 'a8',
				createdAt: 8,
				summary: '第一章已发布',
				route: { workId: WORK_ID, view: 'play', chapterId: CHAPTER_ID },
			},
		})
		expect(state.shown.length).toBe(1)
		state.shown[0]?.click()
		const url = new URL(state.locations[0], 'https://offline.invalid')
		expect(url.pathname).toBe(`/work/${WORK_ID}/play`)
		expect(Object.fromEntries(url.searchParams)).toMatchObject({
			alert: 'a8',
			chapter: CHAPTER_ID,
		})
		uninstall()
	})
})

// ---------------------------------------------------------------------------
// Settings 7-role config round trip
// ---------------------------------------------------------------------------

describe('settings 7-role config round trip', () => {
	let userData: string

	beforeEach(async () => {
		userData = await mkdtemp(join(tmpdir(), 'novelive-config-v2-'))
	})

	afterEach(async () => {
		await rm(userData, { recursive: true, force: true })
	})

	test('roleModelDefaults contains exactly the 7 crew roles plus painterVariant', () => {
		expect(Object.keys(roleModelDefaults).sort()).toEqual(
			[
				'producer',
				'archivist',
				'writer',
				'reviewer',
				'director',
				'painter',
				'art_supervisor',
				'painterVariant',
			].sort(),
		)
		const legacyNames = [
			'organizer',
			'painter-portrait',
			'reviewer-script',
			'illustration-screening',
			'chapter',
			'art',
			'review',
			'artSupervisor',
		]
		for (const legacy of legacyNames) {
			expect(Object.keys(roleModelDefaults)).not.toContain(legacy)
		}
	})

	test('config update/get round-trips every crew role binding and writer defaults', async () => {
		const store = createConfigStore(userData, createTestCipher(), true)
		const roleModels = {
			producer: 'main',
			archivist: 'fast',
			writer: 'writing',
			reviewer: 'main',
			director: 'main',
			painter: 'main',
			painterVariant: 'fast',
			art_supervisor: 'visual',
		} as const
		const writer = {
			style: '克制、近景心理描写',
			constraints: '不使用旁白剧透',
			replacements: [{ find: '虽然但是', replace: '然而', enabled: true }],
		}
		const updated = await store.update({
			production: { roleModels: { ...roleModels }, writer },
		})
		expect(updated.production?.roleModels).toMatchObject(roleModels)
		expect(updated.production?.writer).toMatchObject({
			style: writer.style,
			constraints: writer.constraints,
		})

		// Reopen against the same file: the round trip survives encryption and reload.
		const reopened = createConfigStore(userData, createTestCipher(), true)
		const reread = await reopened.get()
		if ('configError' in reread) throw new Error(reread.configError.reason)
		expect(reread.production?.roleModels).toMatchObject(roleModels)
		expect(reread.production?.writer).toMatchObject({
			style: writer.style,
			constraints: writer.constraints,
		})
		expect(reread.production?.writer.replacements).toHaveLength(1)
		expect(reread.production?.writer).not.toHaveProperty('sampling')

		const writerDefaults = await reopened.resolveWriterDefaults()
		expect(writerDefaults.style).toBe(writer.style)
		expect(writerDefaults.constraints).toBe(writer.constraints)
	})

	test('preflight reports exactly the crew roles, never legacy internal names', async () => {
		const store = createConfigStore(userData, createTestCipher(), true)
		await store.update({
			models: {
				fast: { apiKey: 'offline-key', model: 'offline-fast' },
			},
		})
		const preflight = await store.preflight()
		const productionRoleIds = preflight.roles
			.map((row) => row.role)
			.filter((role) =>
				[
					'producer',
					'archivist',
					'writer',
					'reviewer',
					'director',
					'painter',
					'art_supervisor',
					'painterVariant',
				].includes(role),
			)
		for (const role of [
			'producer',
			'archivist',
			'writer',
			'reviewer',
			'director',
			'painter',
			'art_supervisor',
			'painterVariant',
		]) {
			expect(productionRoleIds).toContain(role)
		}
		for (const row of preflight.roles) {
			expect([
				'organizer',
				'painter-portrait',
				'reviewer-script',
				'illustration-screening',
			]).not.toContain(row.role)
		}
	})

	test('masked config never leaks api keys through the crew-facing read path', async () => {
		const store = createConfigStore(userData, createTestCipher(), true)
		const updated = await store.update({
			models: {
				main: { apiKey: 'offline-secret-key', model: 'offline-main' },
			},
			production: { roleModels: { producer: 'main' } },
		})
		const serialized = JSON.stringify(updated)
		expect(serialized).not.toContain('offline-secret-key')
		expect(updated.models.main.apiKeyMasked).toBe(apiKeyMasked)
	})
})

// ---------------------------------------------------------------------------
// Per-work model override & art_supervisor vision enforcement in creator runtime
// ---------------------------------------------------------------------------

describe('creator runtime per-work model resolution', () => {
	let scratchDir: string
	let dataDir: string
	let projectDir: string

	beforeEach(async () => {
		scratchDir = await mkdtemp(join(tmpdir(), 'novelive-creator-model-'))
		dataDir = join(scratchDir, 'data')
		projectDir = join(scratchDir, 'project')
		await mkdir(join(dataDir, 'projects'), { recursive: true })
	})

	afterEach(async () => {
		await rm(scratchDir, { recursive: true, force: true })
	})

	test('per-work slot override resolves target slot model and rejects non-vision ModelRef on art_supervisor', async () => {
		const cipher = createTestCipher()
		const store = createConfigStore(dataDir, cipher, true)
		await store.update({
			providers: [
				{
					id: 'prov-1',
					name: 'Test Provider',
					format: 'openai-completions',
					compat: 'auto',
					baseUrl: 'https://prov.invalid/v1',
					apiKey: 'sk-prov-secret',
					models: [
						{
							id: 'text-only',
							name: 'plain-text-model',
							kind: 'text',
							vision: false,
						},
						{
							id: 'vision-ok',
							name: 'vision-capable-model',
							kind: 'text',
							vision: true,
						},
					],
				},
			],
			models: {
				fast: {
					format: 'openai-completions',
					compat: 'auto',
					baseUrl: 'https://fast.invalid/v1',
					apiKey: 'sk-fast-secret',
					model: 'fast-slot-model',
					contextWindow: 64_000,
				},
				main: {
					format: 'openai-completions',
					compat: 'auto',
					baseUrl: 'https://main.invalid/v1',
					apiKey: 'sk-main-secret',
					model: 'main-slot-model',
					contextWindow: 64_000,
					inheritFast: false,
				},
				writing: {
					format: 'openai-completions',
					compat: 'auto',
					baseUrl: 'https://writing.invalid/v1',
					apiKey: 'sk-writing-secret',
					model: 'writing-slot-model',
					contextWindow: 64_000,
					inheritFast: false,
				},
				visual: {
					format: 'openai-completions',
					compat: 'auto',
					baseUrl: 'https://visual.invalid/v1',
					apiKey: 'sk-visual-secret',
					model: 'visual-slot-model',
					contextWindow: 64_000,
					inheritFast: false,
				},
			},
			production: {
				roleModels: {
					writer: 'writing',
					art_supervisor: { providerId: 'prov-1', modelId: 'vision-ok' },
				},
				writer: {
					style: '简洁',
					constraints: '',
					replacements: [],
				},
			},
		})

		const resolveModel = createCrewModelResolver(store)
		const writerWithOverride = await resolveModel('writer', {
			workId: WORK_ID,
			sessionId: 'sess-writer',
			workOverrides: { writer: 'fast' },
		})
		expect(writerWithOverride.model.id).toBe('fast-slot-model')
		expect(writerWithOverride.apiKey).toBe('sk-fast-secret')

		await expect(
			resolveModel('art_supervisor', {
				workId: WORK_ID,
				sessionId: 'sess-supervisor',
				workOverrides: {
					art_supervisor: { providerId: 'prov-1', modelId: 'text-only' },
				},
			}),
		).rejects.toMatchObject({ code: 'vision_unsupported' })

		// Also verify end-to-end through createCreatorRuntime command registry.
		const project = await DomainProject.create(projectDir, {
			formatVersion,
			seriesId: 'series-1',
			title: 'Series 1',
			volumeIds: [VOLUME_ID],
		})
		try {
			await project.write(projectFiles.volume(VOLUME_ID), {
				formatVersion,
				volumeId: VOLUME_ID,
				title: 'Volume 1',
				workIds: [WORK_ID],
			})
			await project.write(projectFiles.work(VOLUME_ID, WORK_ID), {
				formatVersion,
				workId: WORK_ID,
				title: 'Work 1',
				chapterIds: [CHAPTER_ID],
				version: 1,
				minReaderVersion: 1,
				appVersion: '0.0.0-test',
				language: 'zh-CN',
				settings: defaultWorkSettings(),
			})
			project.store.upsertWork({
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				title: 'Work 1',
			})
		} finally {
			project.close()
		}
		await writeFile(join(dataDir, 'projects', WORK_ID), projectDir)

		const creatorRuntime = createCreatorRuntime({
			dataDir,
			generation: 1,
			cipher,
			keychainAvailable: true,
			onEvent: () => {},
		})
		try {
			await creatorRuntime.registry.run(
				'crew.memberModel.set',
				{
					workId: WORK_ID,
					role: 'art_supervisor',
					binding: { providerId: 'prov-1', modelId: 'text-only' },
				},
				new AbortController().signal,
			)
			const opened = (await creatorRuntime.registry.run(
				'session.open',
				{
					workId: WORK_ID,
					role: 'art_supervisor',
					anchorKind: 'style',
					anchorId: 'style',
				},
				new AbortController().signal,
			)) as { session: { sessionId: string } }

			await expect(
				creatorRuntime.registry.run(
					'session.send',
					{
						workId: WORK_ID,
						sessionId: opened.session.sessionId,
						text: '检查画风',
					},
					new AbortController().signal,
				),
			).rejects.toMatchObject({ code: 'vision_unsupported' })
		} finally {
			await creatorRuntime.shutdown()
		}
	})
})
