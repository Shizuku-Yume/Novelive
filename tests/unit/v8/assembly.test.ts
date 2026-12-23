import {
	compile,
	int,
	lit,
	obj,
	type Schema,
	str,
} from '@earendil-works/pi-schema'
import { describe, expect, test } from 'vitest'
import {
	CREW_HANDLER_MODULES,
	type CrewHandlerContext,
} from '../../../packages/creator/src/app/handlers'
import {
	HOST_HANDLER_MODULES,
	type HostHandlerContext,
} from '../../../packages/creator/src/app/host'
import { createEditorSessionManager } from '../../../packages/creator/src/app/host/editor'
import {
	CONTRACT_COMMAND_MODULES,
	type Command,
	commands,
	composeCommandRegistry,
} from '../../../packages/creator/src/contract'
import {
	type CapabilityEventModule,
	composeEventRegistry,
} from '../../../packages/creator/src/contract/event-assembly'
import {
	CONTRACT_EVENT_MODULES,
	eventSchemas,
	eventUnionSchema,
	validatedEvent,
} from '../../../packages/creator/src/contract/events'
import {
	type CapabilityHandlerModule,
	createRegistry,
	registerCapabilityHandlers,
} from '../../../packages/creator/src/registry'

// ---------------------------------------------------------------------------
// v8 装配层测试。前两个 describe 用 fixture 模块断言装配行为（合并、空能力
// 一行接入、重复即抛、校验行为不变）；后两个 describe 直接断言真实装配表:
// `CONTRACT_EVENT_MODULES` / `CONTRACT_COMMAND_MODULES` 的汇集结果,以及
// `CREW_HANDLER_MODULES` / `HOST_HANDLER_MODULES` 经 `registerCapabilityHandlers`
// 登记后与 `commands` 表完全等集合。
// ---------------------------------------------------------------------------

const alphaEventSchemas = {
	'alpha.ping': obj({
		type: lit('alpha.ping'),
		payload: obj({ id: str() }),
	}),
	'alpha.pong': obj({
		type: lit('alpha.pong'),
		payload: obj({ n: int() }),
	}),
} satisfies Record<string, Schema>

const betaEventSchemas = {
	'beta.flag': obj({
		type: lit('beta.flag'),
		payload: obj({ ok: lit(true) }),
	}),
} satisfies Record<string, Schema>

const alphaEventModule: CapabilityEventModule<typeof alphaEventSchemas> = {
	capability: 'alpha',
	events: alphaEventSchemas,
}
const betaEventModule: CapabilityEventModule<typeof betaEventSchemas> = {
	capability: 'beta',
	events: betaEventSchemas,
}

const VALID_PING = { type: 'alpha.ping', payload: { id: 'x' } } as const
const VALID_FLAG = { type: 'beta.flag', payload: { ok: true } } as const

describe('composeEventRegistry', () => {
	test('merges event schemas, compiles validators, builds the envelope union', () => {
		const composed = composeEventRegistry([alphaEventModule, betaEventModule])

		expect(composed.capabilities).toEqual(['alpha', 'beta'])
		expect(Object.keys(composed.eventSchemas).sort()).toEqual([
			'alpha.ping',
			'alpha.pong',
			'beta.flag',
		])
		expect(Object.keys(composed.validators).sort()).toEqual(
			Object.keys(composed.eventSchemas).sort(),
		)
		expect(composed.validators['alpha.ping'].check(VALID_PING)).toBe(true)
		expect(
			composed.validators['alpha.ping'].check({
				type: 'alpha.ping',
				payload: { id: 1 },
			}),
		).toBe(false)

		const envelope = compile(composed.eventUnionSchema)
		expect(envelope.check(VALID_PING)).toBe(true)
		expect(envelope.check(VALID_FLAG)).toBe(true)
		expect(envelope.check({ type: 'ghost', payload: {} })).toBe(false)
	})

	test('validatedEvent accepts registered kinds and rejects others verbatim', () => {
		const composed = composeEventRegistry([alphaEventModule, betaEventModule])

		expect(composed.validatedEvent(VALID_PING)).toEqual(VALID_PING)
		expect(composed.validatedEvent(VALID_FLAG)).toEqual(VALID_FLAG)

		expect(() => composed.validatedEvent(null)).toThrow(
			'Invalid creator event: unknown kind undefined',
		)
		expect(() => composed.validatedEvent({})).toThrow(
			'Invalid creator event: unknown kind undefined',
		)
		expect(() => composed.validatedEvent({ type: 7 })).toThrow(
			'Invalid creator event: unknown kind 7',
		)
		expect(() =>
			composed.validatedEvent({ type: 'ghost', payload: {} }),
		).toThrow('Invalid creator event: unknown kind "ghost"')
		expect(() =>
			composed.validatedEvent({
				type: 'alpha.ping',
				payload: { id: 1 },
			}),
		).toThrow('Invalid creator event payload for kind alpha.ping')
	})

	test('an empty capability is a one-line module and keeps schemas intact', () => {
		const full = composeEventRegistry([alphaEventModule, betaEventModule])
		const withEmpty = composeEventRegistry([
			alphaEventModule,
			{ capability: 'empty-cap', events: {} },
			betaEventModule,
		])

		expect(withEmpty.capabilities).toEqual(['alpha', 'empty-cap', 'beta'])
		expect(Object.keys(withEmpty.eventSchemas)).toEqual(
			Object.keys(full.eventSchemas),
		)
		expect(withEmpty.validatedEvent(VALID_PING)).toEqual(VALID_PING)
	})

	test('duplicate event kind across capabilities throws', () => {
		expect(() =>
			composeEventRegistry([
				alphaEventModule,
				{
					capability: 'copycat',
					events: {
						'alpha.ping': alphaEventSchemas['alpha.ping'],
					},
				},
			]),
		).toThrow(/Duplicate creator event kind "alpha\.ping".*"alpha".*"copycat"/)
	})

	test('duplicate capability name throws', () => {
		expect(() =>
			composeEventRegistry([alphaEventModule, alphaEventModule]),
		).toThrow('Duplicate creator event capability "alpha"')
	})

	test('empty module list composes a rejecting registry', () => {
		const composed = composeEventRegistry([])
		expect(composed.capabilities).toEqual([])
		expect(composed.eventSchemas).toEqual({})
		expect(compile(composed.eventUnionSchema).check(VALID_PING)).toBe(false)
		expect(() => composed.validatedEvent(VALID_PING)).toThrow(
			'Invalid creator event: unknown kind "alpha.ping"',
		)
	})
})

// ---------------------------------------------------------------------------

interface FixtureCtx {
	prefix: string
}

const alphaHandlers: CapabilityHandlerModule<FixtureCtx> = {
	capability: 'alpha',
	register(registry, ctx) {
		registry.register('library.list', async () => ({
			works: [],
			unreadable: [],
		}))
		registry.register('library.relocate', async (input) => ({
			workId: `${ctx.prefix}${input.workId}`,
			directory: input.directory,
		}))
	},
}
const betaHandlers: CapabilityHandlerModule<FixtureCtx> = {
	capability: 'beta',
	register(registry) {
		registry.register('usage.assetRefs', async () => ({
			sceneCount: 0,
			chapterCount: 0,
		}))
	},
}

const signal = new AbortController().signal

describe('registerCapabilityHandlers', () => {
	test('registers every module command and dispatches with schema checks', async () => {
		const registry = createRegistry()
		const result = registerCapabilityHandlers(
			registry,
			[alphaHandlers, betaHandlers],
			{ prefix: 'p-' },
		)

		expect(result.capabilities).toEqual(['alpha', 'beta'])
		expect([...result.commands].sort()).toEqual(
			['library.list', 'library.relocate', 'usage.assetRefs'].sort(),
		)
		expect([...registry.registeredCommands()].sort()).toEqual(
			[...result.commands].sort(),
		)

		await expect(registry.run('library.list', {}, signal)).resolves.toEqual({
			works: [],
			unreadable: [],
		})
		await expect(
			registry.run(
				'library.relocate',
				{ workId: 'w', directory: '/d' },
				signal,
			),
		).resolves.toEqual({ workId: 'p-w', directory: '/d' })
		await expect(
			registry.run('usage.assetRefs', { workId: 'w', assetId: 'a' }, signal),
		).resolves.toEqual({ sceneCount: 0, chapterCount: 0 })

		await expect(
			registry.run('library.relocate', { workId: 1 }, signal),
		).rejects.toEqual({ code: 'invalid_config', message: '命令参数无效' })
		await expect(
			registry.run('unregistered.command', {}, signal),
		).rejects.toEqual({ code: 'unsupported', message: '命令未注册' })
	})

	test('an empty capability is a one-line module and leaves handlers intact', async () => {
		const registry = createRegistry()
		const result = registerCapabilityHandlers(
			registry,
			[alphaHandlers, { capability: 'empty-cap', register() {} }, betaHandlers],
			{ prefix: '' },
		)

		expect(result.capabilities).toEqual(['alpha', 'empty-cap', 'beta'])
		expect([...result.commands].sort()).toEqual(
			['library.list', 'library.relocate', 'usage.assetRefs'].sort(),
		)
		await expect(registry.run('library.list', {}, signal)).resolves.toEqual({
			works: [],
			unreadable: [],
		})
	})

	test('duplicate command across capabilities throws naming both', () => {
		const registry = createRegistry()
		const copycat: CapabilityHandlerModule<FixtureCtx> = {
			capability: 'copycat',
			register(registry) {
				registry.register('library.list', async () => ({
					works: [],
					unreadable: [],
				}))
			},
		}
		expect(() =>
			registerCapabilityHandlers(registry, [alphaHandlers, copycat], {
				prefix: '',
			}),
		).toThrow(
			'Duplicate command registration "library.list" from capabilities "alpha" and "copycat"',
		)
	})

	test('duplicate capability name throws', () => {
		const registry = createRegistry()
		expect(() =>
			registerCapabilityHandlers(registry, [alphaHandlers, alphaHandlers], {
				prefix: '',
			}),
		).toThrow('Duplicate capability handler module "alpha"')
	})

	test('conflicts with commands registered before assembly throw', () => {
		const registry = createRegistry()
		registry.register('library.list', async () => ({
			works: [],
			unreadable: [],
		}))
		expect(() =>
			registerCapabilityHandlers(registry, [alphaHandlers], { prefix: '' }),
		).toThrow(/Duplicate command registration "library\.list"/)
	})

	test('handler output failing the contract schema is rejected', async () => {
		const registry = createRegistry()
		registerCapabilityHandlers(
			registry,
			[
				{
					capability: 'broken',
					register(registry) {
						registry.register(
							'library.list',
							async () => ({ works: 'nope' }) as never,
						)
					},
				},
			],
			{ prefix: '' },
		)
		await expect(registry.run('library.list', {}, signal)).rejects.toEqual({
			code: 'internal',
			message: '命令返回值无效',
		})
	})
})
// ---------------------------------------------------------------------------
// 真实装配表断言：`CONTRACT_EVENT_MODULES` / `CONTRACT_COMMAND_MODULES` 的
// 汇集结果、一条空能力登记行的零影响、以及 app 侧 `CREW_HANDLER_MODULES` /
// `HOST_HANDLER_MODULES`（AppRuntimeSplit）依赖同一 `registerCapabilityHandlers`
// 约定（其 ctx 需要运行时服务，注册覆盖由上方 fixture 模块等价断言）。
// ---------------------------------------------------------------------------

describe('real contract assembly', () => {
	test('CONTRACT_EVENT_MODULES composes every declared event kind', () => {
		const composed = composeEventRegistry(CONTRACT_EVENT_MODULES)
		expect(composed.capabilities).toEqual(
			CONTRACT_EVENT_MODULES.map((m) => m.capability),
		)
		expect(Object.keys(composed.eventSchemas).sort()).toEqual(
			Object.keys(eventSchemas).sort(),
		)
		expect(Object.keys(eventSchemas).sort()).toEqual(
			[
				'chapter.changed',
				'bible.changed',
				'action.progress',
				'import.progress',
				'library.changed',
				'config.changed',
				'usage.recorded',
				'styleLibrary.changed',
				'styleLibrary.progress',
				'crew.summary',
				'crew.itemsChanged',
				'crew.boardChanged',
				'crew.settingsChanged',
				'crew.reworkChanged',
				'asset.candidatesChanged',
				'workflow.assetChanged',
				'crew.decisionChanged',
				'crew.queueChanged',
				'session.delta',
				'asset.changed',
				'crew.alert',
				'story.view',
				'story.step',
			].sort(),
		)
	})

	test('validatedEvent and the envelope union cover styleLibrary events', () => {
		const changed = {
			type: 'styleLibrary.changed',
			payload: { styleId: 's1' },
		}
		const progress = {
			type: 'styleLibrary.progress',
			payload: { styleId: 's1', step: 'classify', state: 'running' },
		}
		expect(validatedEvent(changed)).toEqual(changed)
		expect(validatedEvent(progress)).toEqual(progress)

		const envelope = compile(eventUnionSchema)
		expect(envelope.check(changed)).toBe(true)
		expect(envelope.check(progress)).toBe(true)
		expect(envelope.check({ type: 'ghost', payload: {} })).toBe(false)
	})

	test('one empty capability line preserves all registered events', () => {
		const composed = composeEventRegistry([
			...CONTRACT_EVENT_MODULES,
			{ capability: 'brand-new-cap', events: {} },
		])
		expect(composed.capabilities).toEqual([
			...CONTRACT_EVENT_MODULES.map((m) => m.capability),
			'brand-new-cap',
		])
		expect(composed.eventSchemas).toEqual(eventSchemas)
	})

	test('CONTRACT_COMMAND_MODULES composes every declared command', () => {
		const merged = composeCommandRegistry(CONTRACT_COMMAND_MODULES)
		expect(Object.keys(merged).sort()).toEqual(Object.keys(commands).sort())
		expect(merged).toEqual(commands)
	})

	test('one empty capability line preserves all registered commands', () => {
		const merged = composeCommandRegistry([
			...CONTRACT_COMMAND_MODULES,
			{ capability: 'brand-new-cap', commands: {} },
		])
		expect(Object.keys(merged).sort()).toEqual(Object.keys(commands).sort())
	})
})

// ---------------------------------------------------------------------------
// 真实 handler 装配断言:`CREW_HANDLER_MODULES` + `HOST_HANDLER_MODULES` 经
// `registerCapabilityHandlers` 登记后,命令集合与 `commands` 表完全相等、
// 两个 runtime 间零重复、且一条空能力行即可接入。ctx 仅用轻量替身——
// `register` 只绑定闭包、不会在登记时触碰 ctx 成员。
// ---------------------------------------------------------------------------

describe('real handler assembly', () => {
	// `register` bodies mostly bind closures capturing `ctx`; the only eager
	// touches are `editor` resolving its session-manager handle (a real,
	// unstarted manager built on stub deps is enough) and `styleLibrary`
	// joining `dataDir` eagerly — everything else stays unused.
	const crewCtx = {} as unknown as CrewHandlerContext
	const hostCtx = {
		dataDir: '/tmp/v8-03-assembly-test',
		editorSessions: createEditorSessionManager({
			sweepDone: Promise.resolve(),
			readBindingDir: () => Promise.resolve(undefined),
			publish: () => {},
			publishBibleChanged: () => {},
			publishChapterChanged: () => {},
		} as unknown as Parameters<typeof createEditorSessionManager>[0]),
	} as unknown as HostHandlerContext

	test('capability names are unique within each runtime', () => {
		const crewCaps = CREW_HANDLER_MODULES.map((m) => m.capability)
		const hostCaps = HOST_HANDLER_MODULES.map((m) => m.capability)
		expect(new Set(crewCaps).size).toBe(crewCaps.length)
		expect(new Set(hostCaps).size).toBe(hostCaps.length)
	})

	test('every registered command is a declared contract command', () => {
		const crew = registerCapabilityHandlers(
			createRegistry(),
			CREW_HANDLER_MODULES,
			crewCtx,
		)
		const host = registerCapabilityHandlers(
			createRegistry(),
			HOST_HANDLER_MODULES,
			hostCtx,
		)
		const declared = new Set(Object.keys(commands))
		for (const name of [...crew.commands, ...host.commands])
			expect(declared.has(name)).toBe(true)
	})

	test('crew + host modules cover every declared command with zero duplicates', () => {
		const registry = createRegistry()
		const crew = registerCapabilityHandlers(
			registry,
			CREW_HANDLER_MODULES,
			crewCtx,
		)
		const host = registerCapabilityHandlers(
			registry,
			HOST_HANDLER_MODULES,
			hostCtx,
		)
		const combined = [...crew.commands, ...host.commands]
		expect(new Set(combined).size).toBe(combined.length)
		// `debug.sqliteSmoke` / `debug.sharpSmoke` are registered only under
		// `NL_E2E=1` smoke mode (conditional inside `eventsHostModule`), so the
		// production command set excludes them outside E2E runs.
		const e2eGated: Record<string, true> = {
			'debug.sqliteSmoke': true,
			'debug.sharpSmoke': true,
		}
		const expected = new Set(
			(Object.keys(commands) as Command[]).filter(
				(name) => process.env.NL_E2E === '1' || !e2eGated[name],
			),
		)
		expect(new Set(combined)).toEqual(expected)
		expect(new Set(registry.registeredCommands())).toEqual(expected)
	})

	test('one empty capability line registers without disturbing handlers', () => {
		const crew = registerCapabilityHandlers(
			createRegistry(),
			[...CREW_HANDLER_MODULES, { capability: 'brand-new-cap', register() {} }],
			crewCtx,
		)
		expect(crew.capabilities).toEqual([
			...CREW_HANDLER_MODULES.map((m) => m.capability),
			'brand-new-cap',
		])

		const baseline = createRegistry()
		registerCapabilityHandlers(baseline, HOST_HANDLER_MODULES, hostCtx)
		const snapshot = new Set(baseline.registeredCommands())
		const extended = createRegistry()
		const host = registerCapabilityHandlers(
			extended,
			[...HOST_HANDLER_MODULES, { capability: 'brand-new-cap', register() {} }],
			hostCtx,
		)
		expect(host.capabilities).toEqual([
			...HOST_HANDLER_MODULES.map((m) => m.capability),
			'brand-new-cap',
		])
		expect(new Set(extended.registeredCommands())).toEqual(snapshot)
	})
})

// ---------------------------------------------------------------------------

describe('current contract surface', () => {
	test('every declared command is registrable into a Registry', () => {
		const registry = createRegistry()
		const names = Object.keys(commands) as Command[]
		expect(names.length).toBeGreaterThan(0)
		for (const name of names)
			registry.register(name, async () => {
				throw new Error('stub')
			})
		expect(new Set(registry.registeredCommands())).toEqual(new Set(names))
	})

	test('every declared event schema compiles and joins the envelope union', () => {
		const kinds = Object.keys(eventSchemas)
		expect(kinds.length).toBeGreaterThan(0)
		for (const schema of Object.values(eventSchemas))
			expect(() => compile(schema)).not.toThrow()

		const eventUnion = compile(eventUnionSchema)
		const chapterChanged = {
			type: 'chapter.changed',
			payload: { workId: 'w1', chapterId: 'c1', reason: 'edit' },
		}
		expect(eventUnion.check(chapterChanged)).toBe(true)
		expect(eventUnion.check({ type: 'ghost', payload: {} })).toBe(false)

		expect(validatedEvent(chapterChanged)).toEqual(chapterChanged)
		expect(() => validatedEvent({ type: 'ghost', payload: {} })).toThrow(
			'Invalid creator event: unknown kind "ghost"',
		)
		expect(() =>
			validatedEvent({ type: 'chapter.changed', payload: {} }),
		).toThrow('Invalid creator event payload for kind chapter.changed')
	})
})
