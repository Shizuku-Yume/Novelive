import { compile } from '@earendil-works/pi-schema'
import {
	type Command,
	type CommandInput,
	type CommandOutput,
	commands,
} from './contract'

export type CommandHandler<K extends Command> = (
	payload: CommandInput<K>,
	signal: AbortSignal,
) => CommandOutput<K> | Promise<CommandOutput<K>>

/**
 * 只依赖「能登记命令」这一最小能力的 registry 视图：能力 handler 装配
 * （`registerCapabilityHandlers`）与各能力的 `register*` 模块面向它编程，
 * `Registry`（多出 `run` / `registeredCommands`）天然满足它。
 */
export interface CommandRegistryLike {
	register<K extends Command>(name: K, handler: CommandHandler<K>): void
}

export interface Registry extends CommandRegistryLike {
	run(name: string, payload: unknown, signal: AbortSignal): Promise<unknown>
	/** 已登记命令名列表（按登记顺序），供装配层与测试断言覆盖情况。 */
	registeredCommands(): readonly Command[]
}

export function createRegistry(): Registry {
	const handlers = new Map<
		string,
		(payload: unknown, signal: AbortSignal) => Promise<unknown>
	>()

	return {
		register<K extends Command>(name: K, handler: CommandHandler<K>) {
			const input = compile(commands[name].input)
			const output = compile(commands[name].output)
			handlers.set(name, async (payload, signal) => {
				if (!input.check(payload)) {
					throw { code: 'invalid_config', message: '命令参数无效' }
				}
				const result = await handler(payload as CommandInput<K>, signal)
				if (!output.check(result)) {
					throw { code: 'internal', message: '命令返回值无效' }
				}
				return result
			})
		},
		async run(name: string, payload: unknown, signal: AbortSignal) {
			const handler = handlers.get(name)
			if (!handler) {
				throw { code: 'unsupported', message: '命令未注册' }
			}
			return handler(payload, signal)
		},
		registeredCommands() {
			return [...handlers.keys()] as Command[]
		},
	}
}

/**
 * 能力 handler 模块：一个能力把它拥有的全部命令登记进 registry。
 * 没有命令的空能力写 `{ capability: '<name>', register() {} }`——只占一行。
 */
export interface CapabilityHandlerModule<Ctx> {
	readonly capability: string
	readonly register: (registry: CommandRegistryLike, ctx: Ctx) => void
}

/**
 * Handler 装配（handler assembly）：按顺序调用各能力模块的 `register`，把
 * 命令统一登记进 `registry`。
 *
 * 约定：`app/handlers/index.ts` 与 `app/host/modules.ts`（经 `app/host/index.ts`
 * 转发导出）各自维护一张 `*_HANDLER_MODULES` 常量表，运行时调用本函数完成登记；
 * 新增一个能力的 handler 只需往对应表加一行模块声明。
 *
 * 装配期保护：能力名重复、或同一命令被两个能力登记都会立即抛错；若
 * `registry` 暴露 `registeredCommands()`（`createRegistry()` 的结果），与
 * 装配前已登记命令冲突同样抛错。
 */
export function registerCapabilityHandlers<Ctx>(
	registry: CommandRegistryLike,
	modules: readonly CapabilityHandlerModule<Ctx>[],
	ctx: Ctx,
): { capabilities: readonly string[]; commands: readonly Command[] } {
	const capabilities: string[] = []
	const registered: Command[] = []
	const seenCapabilities = new Set<string>()
	const commandOwners = new Map<string, string>()

	if (
		'registeredCommands' in registry &&
		typeof registry.registeredCommands === 'function'
	)
		for (const name of registry.registeredCommands())
			commandOwners.set(name, '(pre-registered)')

	for (const module of modules) {
		if (seenCapabilities.has(module.capability))
			throw new Error(
				`Duplicate capability handler module "${module.capability}"`,
			)
		seenCapabilities.add(module.capability)
		const wrapped: CommandRegistryLike = {
			register(name, handler) {
				const owner = commandOwners.get(name)
				if (owner !== undefined)
					throw new Error(
						`Duplicate command registration "${name}" from capabilities "${owner}" and "${module.capability}"`,
					)
				commandOwners.set(name, module.capability)
				registered.push(name)
				registry.register(name, handler)
			},
		}
		module.register(wrapped, ctx)
		capabilities.push(module.capability)
	}

	return { capabilities, commands: registered }
}
