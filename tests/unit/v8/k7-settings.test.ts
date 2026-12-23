import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, expect, it } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app'
import type {
	Command,
	CommandInput,
	CommandOutput,
	EventEnvelope,
} from '../../../packages/creator/src/contract'
import { createTestCipher } from '../../fixtures/test-cipher'

async function hostTest(run: (ctx: ReturnType<typeof setup>) => Promise<void>) {
	const root = await mkdtemp(join(tmpdir(), 'nl-k7-'))
	const host = setup(root)
	try {
		await run(host)
	} finally {
		await host.host.shutdown()
		await rm(root, { recursive: true, force: true })
	}
}
function setup(root: string) {
	const dataDir = join(root, 'app')
	const host = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	const events: EventEnvelope['event'][] = []
	host.attachEventSink((frame) => {
		if (frame.type === 'event') events.push(frame.envelope.event)
	})
	const call = <K extends Command>(
		name: K,
		input: CommandInput<K>,
		signal = new AbortController().signal,
	) => host.registry.run(name, input, signal) as Promise<CommandOutput<K>>
	async function create(title = '庭院') {
		const sourcePath = join(root, title + '.txt')
		await writeFile(
			sourcePath,
			'第一章 雨夜\n\n灯下，雨声渐远。\n\n第二章 石桥\n\n风吹过庭院。',
		)
		const book = await call('import.file', {
			sourcePath,
			title,
			folder: root,
			encoding: 'utf-8',
		})
		if (book.status !== 'ready') throw new Error(JSON.stringify(book))
		return book
	}
	return { root, host, call, create, events, dataDir }
}

import { fileURLToPath } from 'node:url'
import { projectFiles } from '@novelive/format/model'
import { createCrewAppRuntime } from '../../../packages/creator/src/app'
import {
	createCrewModelResolver,
	createCrewToolContextFactory,
} from '../../../packages/creator/src/app/host/crew-bridge'
import { createConfigStore } from '../../../packages/creator/src/config'
import { crewRoles } from '../../../packages/creator/src/contract/refs'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import { createRegistry } from '../../../packages/creator/src/registry'
import { createReplayFetch } from '../../../packages/creator/src/replay'
import {
	authorChapters,
	isProducerUpdate,
	makeProject,
	prepareVisualResult,
	producerUpdateSse,
	volumeId,
} from '../../fixtures/crew-decisions'
import { kernelSseTurn, textSse } from '../../fixtures/kernel-sse'
import { workA, workB } from '../../fixtures/work-packages/series'

const own = '只使用已确认的角色名。'
const main = { providerId: 'alpha', modelId: 'dialogue' }
const visual = { providerId: 'beta', modelId: 'inspect' }
const quick = { providerId: 'beta', modelId: 'compact' }
const connections: CommandInput<'config.update'> = {
	providers: [
		{
			id: 'alpha',
			name: '甲',
			format: 'openai-completions',
			baseUrl: 'https://alpha.invalid/v1',
			compat: 'openai',
			apiKey: 'offline-test-a',
			models: [
				{
					id: 'dialogue',
					kind: 'text',
					name: 'text-a',
					contextWindow: 128000,
					vision: false,
				},
			],
		},
		{
			id: 'beta',
			name: '乙',
			format: 'openai-completions',
			baseUrl: 'https://beta.invalid/v1',
			compat: 'openai',
			apiKey: 'offline-test-b',
			models: [
				{
					id: 'compact',
					kind: 'text',
					name: 'text-b',
					contextWindow: 128000,
					vision: false,
				},
				{
					id: 'inspect',
					kind: 'text',
					name: 'vision-b',
					contextWindow: 128000,
					vision: true,
				},
			],
		},
	],
	assignments: { main, visual },
	production: {
		roleModels: { writer: 'writing' },
		roleFastModels: { writer: quick },
		roleSettings: {
			writer: {
				systemPrompt: '使用常用字。',
				toolPermissions: { rules_write: false },
			},
			reviewer: {
				responsibilities: [{ stepId: 'chapter_review', maxReviewRounds: 31 }],
			},
		},
	},
}

it('C27 · R:602/604/624 配置重开、播放器倍率与关闭三态，损坏只能显式重置', () =>
	hostTest(async ({ root, events, host, dataDir, call }) => {
		for (const closeAction of ['tray', 'quit', 'ask'] as const)
			expect((await call('config.update', { closeAction })).closeAction).toBe(
				closeAction,
			)
		const patch: CommandInput<'config.update'> = {
			purpose: 'play',
			language: 'ja',
			notifications: {
				confirm: false,
				attention: true,
				chapterReady: false,
				workDone: true,
				sound: false,
			},
			playerDefaults: {
				textMillisecondsPerCharacter: 40,
				autoPlaySpeedMultiplier: 1.75,
				fontSize: 21,
				dialogueOpacity: 0.6,
				dialogueStyle: 'glass',
				skipRead: true,
				fullscreen: true,
			},
			production: { textConcurrency: 7 },
			models: {
				image: {
					concurrency: 3,
					retries: 2,
					postProcess: 'single',
					upscaleTier: 'detail',
				},
			},
		}
		await call('config.update', patch)
		expect(events.some((event) => event.type === 'config.changed')).toBe(true)
		await host.shutdown()
		const reopened = setup(root)
		try {
			const saved = await reopened.call('config.get', {})
			expect(saved).toMatchObject(patch)
			expect(saved).not.toHaveProperty('playerDefaults.volume')
			expect(saved).not.toHaveProperty('playerDefaults.autoPlayInterval')
			await writeFile(join(dataDir, 'config.json'), '{')
			expect(await reopened.call('config.get', {})).toMatchObject({
				configError: { reason: 'invalid_json' },
			})
			expect(await readFile(join(dataDir, 'config.json'), 'utf8')).toBe('{')
			expect(await reopened.call('config.reset', {})).toMatchObject({
				closeAction: 'ask',
				playerDefaults: { autoPlaySpeedMultiplier: 1 },
			})
		} finally {
			await reopened.host.shutdown()
		}
	}))

it('R:603 保留关于页四个原生入口的真实 IPC 线路（静态契约，不调用外部更新和浏览器）', async () => {
	const source = async (file: string) =>
		readFile(
			fileURLToPath(
				new URL(
					'../../../apps/desktop/src/' + file + '/index.ts',
					import.meta.url,
				),
			),
			'utf8',
		)
	const [preload, main] = await Promise.all([source('preload'), source('main')])
	for (const method of ['novelive:about-open', 'novelive:check-updates']) {
		expect(preload).toContain("ipcRenderer.invoke('" + method + "'")
		expect(main).toContain("ipcMain.handle('" + method + "'")
	}
	for (const action of [
		"kind === 'source'",
		"kind === 'license'",
		"kind === 'notices'",
		'shell.openExternal(',
		'shell.openPath(file)',
		'checkUpdates(true)',
	])
		expect(main).toContain(action)
})

it('C06/C07 · B03 · R:605 · S16 稀疏覆盖跟随全局，原色清空，计划与作品一并提交/回滚', () =>
	hostTest(async ({ call, create, events }) => {
		const creationDefaults = {
			adaptation: 'condensed',
			requirements: '尽量保留原文。',
			outputResolution: '4K',
		} as const
		await call('config.update', { creationDefaults })
		const a = await create()
		const b = await create('隔壁')
		const { workId } = a
		const before = await call('workSettings.get', { workId })
		expect(before.settings).toMatchObject(creationDefaults)
		const saved = await call('workSettings.save', {
			workId,
			revision: before.revision,
			patch: {
				adaptation: 'faithful',
				requirements: own,
				workflowPreset: 'full_auto',
				batchingMode: 'write_volume_then_paint',
				accent: '#88AAFF',
				customMarks: { soft: { css: 'color:#a34;', perChar: true } },
				fidelityReview: false,
				styleReview: false,
			},
		})
		expect(saved.settings).toMatchObject({
			adaptation: 'faithful',
			requirements: own,
			accent: '#88AAFF',
			accentSource: 'manual',
			customMarks: { soft: { perChar: true } },
			batchingMode: 'write_volume_then_paint',
		})
		expect(saved.overrides).not.toHaveProperty('outputResolution')
		expect(saved.planRevision).not.toBe(before.planRevision)
		const plan = await call('workflow.get', { workId })
		expect(plan.planRevision).toBe(saved.planRevision)
		expect(plan.steps.find((s) => s.kind === 'chapter_review')?.enabled).toBe(
			false,
		)
		expect(events).toContainEqual(
			expect.objectContaining({
				type: 'crew.settingsChanged',
				payload: expect.objectContaining({
					planRevision: saved.planRevision,
					revision: saved.revision,
				}),
			}),
		)
		await expect(
			call('workSettings.save', {
				workId,
				revision: before.revision,
				patch: { adaptation: 'balanced' },
			}),
		).rejects.toMatchObject({ code: 'stale_revision' })
		await expect(
			call('workSettings.save', {
				workId,
				revision: saved.revision,
				patch: { workflowPreset: '不存在', requirements: '不应落盘' },
			}),
		).rejects.toBeDefined()
		expect(await call('workSettings.get', { workId })).toEqual(saved)
		await call('config.update', {
			creationDefaults: { requirements: '全局二版', outputResolution: '2K' },
		})
		const current = await call('workSettings.get', { workId })
		expect(current.settings).toMatchObject({
			requirements: own,
			outputResolution: '2K',
		})
		const follow = await call('workSettings.save', {
			workId,
			revision: current.revision,
			patch: {
				accent: null,
				followGlobal: ['requirements', 'adaptation'],
				styleReview: true,
			},
		})
		expect(follow.settings).not.toHaveProperty('accent')
		expect(follow.settings).toMatchObject({
			requirements: '全局二版',
			adaptation: 'condensed',
			styleReview: true,
		})
		expect(follow.overrides).not.toHaveProperty('requirements')
		expect(
			(await call('workflow.get', { workId })).steps.find(
				(s) => s.kind === 'chapter_review',
			)?.enabled,
		).toBe(true)
		expect(
			(await call('workSettings.get', { workId: b.workId })).settings,
		).toMatchObject({
			requirements: '全局二版',
			adaptation: 'condensed',
			styleReview: false,
		})
	}))

it('69 · 空书库读取七职务目录和系统提示模板，单项清除全局快速绑定，不动差分与本作覆写', () =>
	hostTest(async ({ call, create }) => {
		await call('config.update', connections)
		for (const role of crewRoles) {
			const global = await call('crew.roleSettings.get', { role })
			expect(global.workId).toBeUndefined()
			expect(global.builtInPrompt.length).toBeGreaterThan(0)
			expect(global.systemPrompt).toBe(
				role === 'writer' ? '使用常用字。' : global.builtInPrompt,
			)
			expect(global.promptSource).toBe(role === 'writer' ? 'global' : 'default')
			expect(global.tools.length).toBeGreaterThan(0)
			expect(global.tools.every((t) => t.description.length > 0)).toBe(true)
		}
		const global = await call('crew.roleSettings.get', { role: 'writer' })
		expect(global.tools.find((t) => t.name === 'rules_write')).toMatchObject({
			enabled: false,
			source: 'global',
		})
		expect(global.effectiveFastBinding.actualModel).toBe('text-b')
		expect((await call('library.list', {})).works).toEqual([])
		await call('config.update', {
			production: { roleFastModels: { painter: main, painterVariant: quick } },
		})
		const { workId } = await create()
		const get = (role: 'writer' | 'painter' | 'painterVariant') =>
			call('crew.roleSettings.get', { workId, role })
		const local = await get('writer')
		expect(local.builtInPrompt).toBe(global.builtInPrompt)
		expect(local.tools).toEqual(global.tools)
		const save = async (
			role: 'writer' | 'painterVariant',
			fastBinding: typeof main | null,
		) =>
			call('crew.roleSettings.save', {
				workId,
				role,
				revision: (await get(role)).revision,
				patch: { fastBinding },
			})
		await save('writer', main)
		await save('painterVariant', main)
		expect((await get('writer')).effectiveFastBinding).toMatchObject({
			source: 'work',
			actualModel: 'text-a',
		})
		expect((await get('painterVariant')).effectiveFastBinding).toMatchObject({
			source: 'work',
			actualModel: 'text-a',
		})
		await save('painterVariant', null)
		expect((await get('painterVariant')).effectiveFastBinding).toMatchObject({
			source: 'global',
			actualModel: 'text-b',
		})
		expect((await get('painter')).effectiveFastBinding.actualModel).toBe(
			'text-a',
		)
		await save('writer', null)
		expect((await get('writer')).effectiveFastBinding).toMatchObject({
			source: 'global',
			actualModel: 'text-b',
		})
		await call('config.update', {
			production: { roleFastModels: { writer: null } },
		})
		const current = await call('config.get', {})
		expect(current).toMatchObject({
			production: { roleFastModels: { painter: main, painterVariant: quick } },
		})
		if ('configError' in current) throw Error(current.configError.reason)
		expect(current.production.roleFastModels).not.toHaveProperty('writer')
		expect((await get('writer')).effectiveFastBinding).toMatchObject({
			source: 'regular',
			actualModel: 'text-a',
		})
		await call('config.update', {
			production: { roleFastModels: { writer: quick, painterVariant: null } },
		})
		expect((await get('writer')).effectiveFastBinding).toMatchObject({
			source: 'global',
			actualModel: 'text-b',
		})
		expect((await get('painterVariant')).effectiveFastBinding.source).toBe(
			'regular',
		)
		expect((await get('painter')).effectiveFastBinding.actualModel).toBe(
			'text-a',
		)
	}))

it('92-8 · 本作可独立恢复内置或跟随全局，恢复默认不改工具权限', () =>
	hostTest(async ({ call, create }) => {
		await call('config.update', connections)
		const { workId } = await create()
		const role = 'writer'
		const read = () => call('crew.roleSettings.get', { role, workId })
		const inherited = await read()
		expect(inherited.builtInPrompt).toContain('{{targetLanguage}}')
		const reset = await call('crew.roleSettings.save', {
			workId,
			role,
			revision: inherited.revision,
			patch: { systemPrompt: inherited.builtInPrompt },
		})
		expect(reset.promptSource).toBe('default')
		expect(reset.systemPrompt).toBe(inherited.builtInPrompt)
		await call('config.update', {
			production: {
				roleSettings: { writer: { systemPrompt: '仅保留对白。' } },
			},
		})
		const pinned = await read()
		expect(pinned.systemPrompt).toBe(inherited.builtInPrompt)
		const follow = await call('crew.roleSettings.save', {
			workId,
			role,
			revision: pinned.revision,
			patch: { systemPrompt: null },
		})
		expect(follow.overrides).not.toHaveProperty('systemPrompt')
		expect(follow).toMatchObject({
			promptSource: 'global',
			systemPrompt: '仅保留对白。',
		})
		await call('config.update', {
			production: { roleSettings: { writer: { systemPrompt: '' } } },
		})
		const restored = await read()
		expect(restored.promptSource).toBe('default')
		expect(restored.systemPrompt).toBe(inherited.builtInPrompt)
		expect(restored.tools).toEqual(inherited.tools)
	}))

it('C31 · S10 七职务独立常规/快速选项，差分、跨供应商、预检、职责和能力回退', () =>
	hostTest(async ({ create, call }) => {
		const configured = await call('config.update', connections)
		expect(JSON.stringify(configured)).not.toContain('offline-test')
		const { workId } = await create()
		const get = (role: CommandInput<'crew.roleSettings.get'>['role']) =>
			call('crew.roleSettings.get', { role, workId })
		expect((await get('writer')).effectiveBinding).toMatchObject({
			actualModel: 'text-a',
			source: 'global',
			fallbackReason: 'slot_unavailable',
		})
		expect((await get('producer')).effectiveFastBinding).toMatchObject({
			source: 'regular',
			fallbackReason: 'fast_unset',
			actualModel: 'text-a',
		})
		for (const role of crewRoles) {
			const view = await get(role)
			expect(view.builtInPrompt.length).toBeGreaterThan(0)
			expect(view.tools.every((t) => t.description.length > 0)).toBe(true)
			const fastBinding = role === 'art_supervisor' ? visual : quick
			const saved = await call('crew.roleSettings.save', {
				workId,
				role,
				revision: view.revision,
				patch: {
					binding: role === 'art_supervisor' ? visual : main,
					fastBinding,
				},
			})
			expect(saved.effectiveBinding).toMatchObject({
				source: 'work',
				actualModel: role === 'art_supervisor' ? 'vision-b' : 'text-a',
			})
			expect(saved.effectiveFastBinding).toMatchObject({
				source: 'work',
				providerId: 'beta',
				actualModel: role === 'art_supervisor' ? 'vision-b' : 'text-b',
			})
		}
		const variant = await get('painterVariant')
		await call('crew.roleSettings.save', {
			workId,
			role: 'painterVariant',
			revision: variant.revision,
			patch: { binding: quick },
		})
		expect((await get('painterVariant')).effectiveBinding.actualModel).toBe(
			'text-b',
		)
		expect((await get('painter')).effectiveBinding.actualModel).toBe('text-a')
		const writer = await get('writer')
		expect(writer.tools.find((t) => t.name === 'rules_write')).toMatchObject({
			source: 'global',
			enabled: false,
		})
		await expect(
			call('crew.roleSettings.save', {
				workId,
				role: 'writer',
				revision: writer.revision,
				patch: { toolPermissions: { bible_write: true } },
			}),
		).rejects.toBeDefined()
		const updated = await call('crew.roleSettings.save', {
			workId,
			role: 'writer',
			revision: writer.revision,
			patch: { toolPermissions: { rules_write: true }, systemPrompt: own },
		})
		expect(updated.promptSource).toBe('work')
		expect(updated.systemPrompt).toBe(own)
		expect(updated.builtInPrompt).toBe(writer.builtInPrompt)
		await expect(
			call('crew.roleSettings.save', {
				workId,
				role: 'writer',
				revision: writer.revision,
				patch: { systemPrompt: '覆盖旧值' },
			}),
		).rejects.toMatchObject({ code: 'stale_revision' })
		const cleared = await call('crew.roleSettings.save', {
			workId,
			role: 'writer',
			revision: updated.revision,
			patch: {
				systemPrompt: null,
				toolPermissions: { rules_write: null },
				binding: null,
				fastBinding: null,
			},
		})
		expect(cleared).toMatchObject({
			promptSource: 'global',
			systemPrompt: '使用常用字。',
			binding: null,
			fastBinding: null,
			effectiveFastBinding: { source: 'global', actualModel: 'text-b' },
		})
		expect(cleared.tools.find((t) => t.name === 'rules_write')).toMatchObject({
			source: 'global',
			enabled: false,
		})
		const reviewer = await get('reviewer')
		expect(reviewer.responsibilities).toContainEqual(
			expect.objectContaining({
				stepId: 'chapter_review',
				maxReviewRounds: 31,
			}),
		)
		const changed = await call('crew.roleSettings.save', {
			role: 'reviewer',
			workId,
			revision: reviewer.revision,
			patch: {
				responsibilities: [
					{ stepId: 'chapter_review', maxReviewRounds: 40, autoAccept: false },
				],
				toolPermissions: { review_submit: false },
			},
		})
		expect(
			(await call('workflow.get', { workId })).steps.find(
				(s) => s.stepId === 'chapter_review',
			),
		).toMatchObject({ maxRetries: 39, maxReviewRounds: 40, gate: 'manual' })
		const restored = await call('crew.roleSettings.save', {
			workId,
			role: 'reviewer',
			revision: changed.revision,
			patch: { responsibilities: null },
		})
		expect(restored.responsibilities[0].maxReviewRounds).toBe(31)
		const step = await call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [
				{
					stepId: 'chapter_write',
					role: 'writer',
					enabled: true,
					gate: 'auto',
					modelBinding: quick,
				},
			],
		})
		const resolved = await call('crew.roleSettings.get', {
			workId,
			role: 'writer',
			stepId: 'chapter_write',
		})
		expect(resolved.effectiveBinding).toMatchObject({
			source: 'step',
			actualModel: 'text-b',
		})
		const preflight = await call('config.preflight', {
			workId,
			planRevision: step.planRevision,
		})
		for (const role of [...crewRoles, 'painterVariant', 'image'])
			expect(preflight.roles.some((row) => row.role === role)).toBe(true)
		expect(
			preflight.steps?.find((s) => s.stepId === 'chapter_write'),
		).toMatchObject({ bindingSource: 'step', model: { id: 'text-b' } })
		expect(preflight.problems).toContainEqual(
			expect.objectContaining({
				role: 'image',
				capability: 'image',
				settingRoute: 'settings/models/image',
				actions: ['open_connection'],
			}),
		)
		expect(preflight.problems).toContainEqual(
			expect.objectContaining({
				stepId: 'chapter_review',
				code: 'tool_disabled',
				capability: 'review_submit',
				actions: ['enable_tool'],
			}),
		)
		await expect(
			call('config.preflight', { workId, planRevision: restored.planRevision }),
		).rejects.toMatchObject({ code: 'stale_revision' })
	}))

it('S23 · R:606 从首章编辑结果写成本作规则，区分全组、职务和章节并能清理', () =>
	hostTest(async ({ create, call }) => {
		const { workId, projectDir } = await create()
		const other = await create('另作')
		using project = await DomainProject.open(projectDir)
		const [first, second] = project.store.listChapters(workId)
		await authorChapters(project, workId)
		const target = { workId, chapterId: first.chapterId }
		const { editorId, chapter } = await call('editor.open', target)
		const result = await call('editor.editLine', {
			...target,
			editorId,
			expectedRevision: chapter.revision,
			sceneId: '12345678',
			edit: {
				kind: 'text',
				lineId: 'aaaa',
				previous: ': 灯下，雨声渐远。',
				next: ': 石桥，雨声渐远。',
			},
		})
		const edit = result.scenes[0].nvs.match(/: (.+?)，雨声渐远。 #aaaa/)?.[1]
		expect(edit).toBe('石桥')
		const all = await call('crew.rules.add', {
			workId,
			role: 'all',
			text: '全组统一人名。',
		})
		const writer = await call('crew.rules.add', {
			workId,
			role: 'writer',
			text: `把编辑后的「${edit}」用作固定译法。`,
		})
		expect(writer.rule.text).toBe('把编辑后的「石桥」用作固定译法。')
		const local = await call('crew.rules.add', {
			workId,
			role: 'writer',
			scopeChapterId: first.chapterId,
			text: own,
		})
		const list = async (chapterId: string) =>
			(
				await call('crew.rules.list', { workId, chapterId, role: 'writer' })
			).rules.map((r) => r.ruleId)
		expect(await list(first.chapterId)).toEqual(
			expect.arrayContaining([
				all.rule.ruleId,
				writer.rule.ruleId,
				local.rule.ruleId,
			]),
		)
		expect(await list(second.chapterId)).not.toContain(local.rule.ruleId)
		expect(
			(await call('crew.rules.list', { workId: other.workId })).rules,
		).toHaveLength(0)
		const saved = await call('crew.rules.update', {
			workId,
			ruleId: local.rule.ruleId,
			text: '修订后的用法。',
			enabled: false,
		})
		expect(saved.rule).toMatchObject({ text: '修订后的用法。', enabled: false })
		for (const entry of [local, writer, all])
			expect(
				(await call('crew.rules.remove', { workId, ruleId: entry.rule.ruleId }))
					.removed,
			).toBe(true)
		expect(await list(first.chapterId)).toEqual([])
	}))

it('C32 · B03 · S10/S16 直聊按本作/快速绑定解析；拒绝越权调用，允许本作编剧和制片按修订写回；重启仍按本作实际派发', async () => {
	const root = await mkdtemp(join(tmpdir(), 'nl-k7-model-'))
	try {
		for (const mode of ['record', 'strict'] as const) {
			const base = join(root, mode)
			await mkdir(base)
			using project = await makeProject(join(base, 'project'), workA, 1)
			using other = await makeProject(join(base, 'other'), workB, 1)
			const config = createConfigStore(base, createTestCipher(), true)
			const global = await config.update(connections)
			const requests: {
				model: string
				tools?: { function: { name: string } }[]
				messages: unknown[]
			}[] = []
			let afterDispatch: (() => Promise<void>) | undefined
			const observe = async (req: Request) => {
				if (isProducerUpdate(await req.clone().text())) return
				requests.push(await req.clone().json())
				if (afterDispatch) {
					const save = afterDispatch
					afterDispatch = undefined
					await save()
					expect(req.signal.aborted).toBe(false)
				}
			}
			let done = Promise.withResolvers<void>()
			const frames: Response[] = []
			const fetch = createReplayFetch({
				mode,
				directory: join(root, 'recordings'),
				normalizeIds: true,
				rebindIds: true,
				onReplay: observe,
				fetch: async (input, init) => {
					if (mode === 'strict') throw new Error('禁止真实外连。')
					const request = new Request(input, init)
					if (isProducerUpdate(await request.clone().text()))
						return producerUpdateSse()
					await observe(request)
					const next = frames.shift()
					if (!next) throw new Error('离线脚本未预期的请求。')
					return next
				},
			})
			const open = () => {
				const app = createCrewAppRuntime({
					cacheDir: join(base, 'cache'),
					resolveProjectDir: async (id) =>
						id === workA ? project.root : other.root,
					listBoundWorkIds: async () => [workA, workB],
					resolveModel: createCrewModelResolver(config),
					toolContextFactory: createCrewToolContextFactory({
						config,
						strictReplayOptions: () => undefined,
					}),
					readWriterConfig: () => config.resolveWriterDefaults(),
					readCrewConfig: async () => {
						const current = await config.get()
						if ('configError' in current) throw Error('测试配置损坏。')
						return current
					},
					fetch,
					publishEvent() {},
					onActiveChange: (_workId, active) => {
						if (!active) done.resolve()
					},
				})
				const registry = createRegistry()
				app.register(registry)
				return {
					app,
					call: <K extends Command>(name: K, input: CommandInput<K>) =>
						registry.run(name, input, new AbortController().signal) as Promise<
							CommandOutput<K>
						>,
				}
			}
			let instance = open()
			const workId = workA
			const turn = async (
				role: 'writer' | 'producer',
				text: string,
				tool: string,
				args: unknown,
				fast = false,
			) => {
				const { call } = instance
				const {
					session: { sessionId },
				} = await call('session.open', {
					workId,
					role,
					anchorKind: role === 'writer' ? 'chapter' : 'work',
					anchorId: role === 'writer' ? 'ch-1' : workId,
				})
				const first = requests.length
				done = Promise.withResolvers<void>()
				if (mode === 'record')
					frames.push(
						kernelSseTurn('核实本作。', [{ name: tool, args }]),
						textSse('已处理。'),
					)
				await call('session.send', { workId, sessionId, text, fast })
				await done.promise
				const final = await call('session.get', { workId, sessionId })
				expect(
					final.entries.at(-1)?.text,
					JSON.stringify(final.entries.slice(-2)),
				).toBe('已处理。')
				expect(requests).toHaveLength(first + 2)
				return requests[first]
			}
			try {
				const { call } = instance
				const initial = await call('crew.roleSettings.get', {
					workId,
					role: 'writer',
				})
				await call('crew.roleSettings.save', {
					workId,
					role: 'writer',
					revision: initial.revision,
					patch: {
						binding: main,
						systemPrompt: `${own}目标语言：{{targetLanguage}}`,
					},
				})
				const allowed = await turn(
					'writer',
					'将文风切换为清新。',
					'writer_config_write',
					{ style: '本作独有文风。' },
				)
				expect(allowed.model).toBe('text-a')
				const replaced = (messages: unknown[]) => {
					const sent = JSON.stringify(messages)
					expect(sent).toContain(`${own}目标语言：en`)
					expect(sent).not.toContain('使用常用字。')
					expect(sent).not.toContain('编剧（Writer）')
					expect(sent).not.toContain('{{targetLanguage}}')
				}
				replaced(allowed.messages)
				assert(allowed.tools, '编剧应收到本作可用的工具')
				const tools = allowed.tools.map((t) => t.function.name)
				expect(tools).toContain('writer_config_write')
				expect(tools).not.toContain('bible_write')
				expect(tools).not.toContain('rules_write')
				const local = await call('crew.rules.list', { workId })
				expect(local.writerConfig?.style).toBe('本作独有文风。')
				expect(
					(await call('crew.rules.list', { workId: workB })).writerConfig,
				).toEqual(global.production.writer)
				expect(await config.resolveWriterDefaults()).toEqual(
					global.production.writer,
				)
				const denied = await turn(
					'writer',
					'快速核对。',
					'rules_write',
					{ action: 'add', text: '越权要求不能落盘。' },
					true,
				)
				expect(denied.model).toBe('text-b')
				expect((await call('crew.rules.list', { workId })).rules).toHaveLength(
					0,
				)
				// 第一轮已发给乙，先保存新的快速绑定，再放行乙的工具调用响应。
				const saveFast = async (fastBinding: typeof main | null) => {
					const role = 'writer'
					const { revision } = await call('crew.roleSettings.get', {
						workId,
						role,
					})
					await call('crew.roleSettings.save', {
						workId,
						role,
						revision,
						patch: { fastBinding },
					})
				}
				const first = requests.length
				afterDispatch = () => saveFast(main)
				await turn('writer', '核实生效的规则。', 'rules_list', {}, true)
				expect(requests.slice(first).map((r) => r.model)).toEqual([
					'text-b',
					'text-a',
				])
				expect(requests[first + 1].messages).toContainEqual(
					expect.objectContaining({ role: 'tool' }),
				)
				afterDispatch = () => saveFast(null)
				await turn('writer', '再次核实规则。', 'rules_list', {}, true)
				expect(requests.slice(first + 2).map((r) => r.model)).toEqual([
					'text-a',
					'text-b',
				])
				const before = await call('workflow.get', { workId })
				await turn('producer', '交办要求。', 'workflow_update_work_settings', {
					requirements: own,
					adaptation: 'condensed',
				})
				expect(
					(await call('workSettings.get', { workId })).overrides,
				).toMatchObject({ requirements: own, adaptation: 'condensed' })
				expect(
					(await project.read(projectFiles.work(volumeId, workId))).settings
						.requirements,
				).toBe(own)
				await turn('producer', '请先核对顺序。', 'workflow_update_plan', {
					planRevision: before.planRevision,
					steps: [
						{
							id: 'chapter_inspect',
							role: 'art_supervisor',
							enabled: true,
							gate: 'auto',
						},
						{
							id: 'chapter_paint',
							role: 'painter',
							enabled: true,
							gate: 'auto',
						},
					],
				})
				expect((await call('workflow.get', { workId })).planRevision).toBe(
					before.planRevision,
				)
				await turn('producer', '把编剧步骤指定为乙。', 'workflow_update_plan', {
					planRevision: before.planRevision,
					steps: [
						{
							id: 'chapter_write',
							role: 'writer',
							enabled: true,
							gate: 'auto',
							modelBinding: quick,
						},
					],
				})
				const changed = await call('workflow.get', { workId })
				expect(
					changed.steps.find((s) => s.stepId === 'chapter_write')?.modelBinding,
				).toEqual(quick)
				await instance.app.shutdown()
				instance = open()
				expect(
					(
						await instance.call('crew.roleSettings.get', {
							workId,
							role: 'writer',
							stepId: 'chapter_write',
						})
					).effectiveBinding,
				).toMatchObject({ source: 'step', actualModel: 'text-b' })
				expect(
					(await instance.call('crew.rules.list', { workId })).writerConfig
						?.style,
				).toBe('本作独有文风。')
				await prepareVisualResult({ project, workId, volumeId })
				await instance.call('workflow.update', {
					workId,
					scopeKind: 'work',
					steps: [
						{
							stepId: 'outline',
							role: 'archivist',
							enabled: true,
							gate: 'auto',
						},
						{
							stepId: 'first_chapter_visual',
							role: 'painter',
							enabled: true,
							gate: 'auto',
						},
						{
							stepId: 'chapter_write',
							role: 'writer',
							enabled: true,
							gate: 'auto',
							modelBinding: quick,
						},
						{
							stepId: 'chapter_review',
							role: 'reviewer',
							enabled: false,
							gate: 'auto',
						},
						{
							stepId: 'chapter_direct',
							role: 'director',
							enabled: false,
							gate: 'auto',
						},
						{
							stepId: 'chapter_paint',
							role: 'painter',
							enabled: false,
							gate: 'auto',
						},
						{
							stepId: 'chapter_inspect',
							role: 'art_supervisor',
							enabled: false,
							gate: 'auto',
						},
						{
							stepId: 'ch1_playtest',
							role: 'producer',
							enabled: true,
							gate: 'auto',
						},
					],
				})
				if (mode === 'record')
					frames.push(
						textSse('已核对庭院。'),
						textSse('备料笔记：p0001 雨声。'),
						textSse(
							'scene 雨后\nsource p0001-p0001\n\n: 正式落笔在此。 #bbbb\n',
						),
					)
				const callIndex = requests.length
				await instance.call('crew.start', { workId })
				await expect
					.poll(
						async () => (await instance.call('crew.queue', {})).activeWorkId,
						{ timeout: 12_000 },
					)
					.toBeNull()
				expect(requests.slice(callIndex).map((r) => r.model)).toEqual([
					'text-a',
					'text-b',
					'text-b',
				])
				expect(requests.at(-2)?.tools?.map((t) => t.function.name)).toContain(
					'source_read',
				)
				expect(requests.at(-1)).not.toHaveProperty('tools')
				replaced(requests[callIndex + 2].messages)
				expect(JSON.stringify(requests.at(-1)?.messages)).toContain(
					'备料笔记：p0001 雨声。',
				)
				const chapter = await project.read(
					projectFiles.chapter({ volumeId, workId, chapterId: 'ch-1' }),
				)
				const script = await project.readFile(
					projectFiles.scene(
						{ volumeId, workId, chapterId: 'ch-1' },
						chapter.sceneIds[0],
					),
				)
				expect(script.toString('utf8')).toContain('正式落笔在此')
				expect(frames).toHaveLength(0)
			} finally {
				await instance.app.shutdown()
			}
		}
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
