import type { Schema, Static } from '@earendil-works/pi-schema'
import { crewCommands } from './crew'
import { editorCommands } from './editor'
import { importCommands } from './import'
import { libraryCommands } from './library'
import { configModelCommands } from './models'
import { productionCommands } from './production'
import type { UnionToIntersection } from './shared'
import { styleLibraryCommands } from './style-library'
import { eventsListCommand } from './transport'
import { usageCommands } from './usage'

/**
 * 命令装配（command assembly）：把各能力分片声明的命令表汇集成一份
 * 注册结果，与 `contract/event-assembly.ts` 的事件装配同构。
 *
 * 约定：每个拥有命令的能力分片导出一张 `<name>Commands` 常量表
 * （`command -> { input, output }`），写进 `CONTRACT_COMMAND_MODULES`，
 * 再由 `composeCommandRegistry` 合并出 `commands` / `Command` /
 * `CommandInput` / `CommandOutput`。新增一个能力的命令只需在
 * `CONTRACT_COMMAND_MODULES` 加一行模块声明；重复的命令名直接抛错。
 *
 * 本文件属于 contract 层：只允许依赖 `@earendil-works/pi-schema` 与
 * sibling `contract/*` 分片。
 */

export interface CommandSpec {
	readonly input: Schema
	readonly output: Schema
}

export type CommandSpecMap = Record<string, CommandSpec>

export interface CapabilityCommandModule<
	T extends CommandSpecMap = CommandSpecMap,
> {
	readonly capability: string
	readonly commands: T
}

type SpecValues<Commands> = {
	[K in keyof Commands]: Commands[K] extends CommandSpec
		? Commands[K]
		: CommandSpec
}

/**
 * `MergedCommandSpecs<[{commands: A}, {commands: B}]>` 得到 `A & B` 形式的
 * 合并命令表，键位保持精确，因此 `keyof` 仍得出全部命令名的字面量联合；
 * 空元组退化为 `{}`（`keyof` 为 `never`）。
 */
export type MergedCommandSpecs<
	Modules extends readonly CapabilityCommandModule[],
> = SpecValues<UnionToIntersection<Modules[number]['commands']>>

/**
 * 合并各能力分片的命令表：重复能力名或重复命令名（跨分片撞名）都直接抛错，
 * 让注册表在装配期就暴露冲突而不是悄悄互相覆盖。
 */
export function composeCommandRegistry<
	const Modules extends readonly CapabilityCommandModule[],
>(modules: Modules): MergedCommandSpecs<Modules> {
	type Commands = MergedCommandSpecs<Modules>

	const seenCapabilities = new Set<string>()
	const commandOwners = new Map<string, string>()
	const commands: Record<string, CommandSpec> = {}

	for (const module of modules) {
		if (seenCapabilities.has(module.capability))
			throw new Error(
				`Duplicate creator command capability "${module.capability}"`,
			)
		seenCapabilities.add(module.capability)
		for (const [name, spec] of Object.entries(module.commands)) {
			const owner = commandOwners.get(name)
			if (owner !== undefined)
				throw new Error(
					`Duplicate creator command ${JSON.stringify(name)} registered by capabilities ${JSON.stringify(owner)} and ${JSON.stringify(module.capability)}`,
				)
			commandOwners.set(name, module.capability)
			commands[name] = spec
		}
	}

	return commands as Commands
}

export const CONTRACT_COMMAND_MODULES = [
	{ capability: 'crew', commands: crewCommands },
	{ capability: 'usage', commands: usageCommands },
	{ capability: 'editor', commands: editorCommands },
	{ capability: 'production', commands: productionCommands },
	{ capability: 'import', commands: importCommands },
	{ capability: 'styleLibrary', commands: styleLibraryCommands },
	{ capability: 'library', commands: libraryCommands },
	{ capability: 'models', commands: configModelCommands },
	{
		capability: 'transport',
		commands: { 'events.list': eventsListCommand },
	},
] as const satisfies readonly CapabilityCommandModule[]

export const commands = composeCommandRegistry(CONTRACT_COMMAND_MODULES)

export type Command = keyof typeof commands
export type CommandInput<K extends Command> = Static<
	(typeof commands)[K]['input']
>
export type CommandOutput<K extends Command> = Static<
	(typeof commands)[K]['output']
>
