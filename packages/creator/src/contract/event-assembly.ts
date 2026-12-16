import {
	compile,
	type Schema,
	type Static,
	union,
	type Validator,
} from '@earendil-works/pi-schema'
import type { UnionToIntersection } from './shared'

/**
 * 事件装配（event assembly）：把各能力分片声明的事件 schema 汇集成一份
 * 登记结果。
 *
 * 约定：每个拥有事件的能力分片导出一张 `<name>EventSchemas` 常量表
 * （`eventType -> Schema`），`contract/events.ts` 把它们包成
 * `CapabilityEventModule` 写进 `CONTRACT_EVENT_MODULES`，再由本函数合并出
 * `eventSchemas` / `validators` / `eventUnionSchema` / `validatedEvent`。
 * 新增一个能力的事件只需在 `CONTRACT_EVENT_MODULES` 加一行模块声明（没有
 * 事件的能力写 `{ capability: '<name>', events: {} }`，同样只占一行）；
 * 未登记的事件 kind 会被 `validatedEvent` 拒绝，重复登记直接抛错。
 *
 * 本文件属于 contract 层：只允许依赖 `@earendil-works/pi-schema`。
 */

export type EventSchemaMap = Record<string, Schema>

export interface CapabilityEventModule<
	T extends EventSchemaMap = EventSchemaMap,
> {
	readonly capability: string
	readonly events: T
}

type SchemaValues<Events> = {
	[K in keyof Events]: Events[K] extends Schema ? Events[K] : Schema
}

/**
 * `MergedEventSchemas<[{events: A}, {events: B}]>` 得到 `A & B` 形式的合并
 * schema 表，键位保持精确，因此 `keyof` 仍得出全部事件 kind 的字面量联合；
 * 空元组退化为 `{}`（`keyof` 为 `never`）。
 */
export type MergedEventSchemas<
	Modules extends readonly CapabilityEventModule[],
> = SchemaValues<UnionToIntersection<Modules[number]['events']>>

export type ComposedEventKind<Schemas extends EventSchemaMap> = keyof Schemas &
	string

export type ComposedEvent<Schemas extends EventSchemaMap> = {
	[K in keyof Schemas]: Static<Schemas[K]>
}[keyof Schemas]

export interface ComposedEventRegistry<Schemas extends EventSchemaMap> {
	/** 登记过的能力名（含没有事件的空能力），按声明顺序排列。 */
	readonly capabilities: readonly string[]
	/** 事件 kind -> payload schema 的合并表。 */
	readonly eventSchemas: Schemas
	/** 由 `eventSchemas` 自动编译出的校验器表（单一事实来源）。 */
	readonly validators: {
		readonly [K in keyof Schemas]: Validator<Static<Schemas[K]>>
	}
	/** `union(Object.values(eventSchemas))`，供 transport `envelope.event` 使用。 */
	readonly eventUnionSchema: Schema<Static<Schemas[keyof Schemas]>>
	/** 与 `contract/events.ts` 的 `validatedEvent` 行为与报错完全一致。 */
	validatedEvent(event: unknown): ComposedEvent<Schemas>
}

export function composeEventRegistry<
	const Modules extends readonly CapabilityEventModule[],
>(modules: Modules): ComposedEventRegistry<MergedEventSchemas<Modules>> {
	type Schemas = MergedEventSchemas<Modules>

	const capabilities: string[] = []
	const seenCapabilities = new Set<string>()
	const schemaOwners = new Map<string, string>()
	const eventSchemas: Record<string, Schema> = {}

	for (const module of modules) {
		if (seenCapabilities.has(module.capability))
			throw new Error(
				`Duplicate creator event capability "${module.capability}"`,
			)
		seenCapabilities.add(module.capability)
		capabilities.push(module.capability)
		for (const [kind, schema] of Object.entries(module.events)) {
			const owner = schemaOwners.get(kind)
			if (owner !== undefined)
				throw new Error(
					`Duplicate creator event kind ${JSON.stringify(kind)} registered by capabilities ${JSON.stringify(owner)} and ${JSON.stringify(module.capability)}`,
				)
			schemaOwners.set(kind, module.capability)
			eventSchemas[kind] = schema
		}
	}

	const validators: Record<string, Validator> = {}
	for (const [kind, schema] of Object.entries(eventSchemas))
		validators[kind] = compile(schema)

	// union([]) 编译为恒失败的 schema，空能力集合时 envelope 不放行任何事件。
	const eventUnionSchema = union(
		Object.values(eventSchemas) as Schema<Static<Schemas[keyof Schemas]>>[],
	)

	function validatedEvent(event: unknown): ComposedEvent<Schemas> {
		if (
			typeof event !== 'object' ||
			event === null ||
			!('type' in event) ||
			typeof event.type !== 'string' ||
			!(event.type in validators)
		)
			throw new Error(
				`Invalid creator event: unknown kind ${JSON.stringify(
					typeof event === 'object' && event !== null && 'type' in event
						? event.type
						: undefined,
				)}`,
			)
		const kind = event.type
		const validator = validators[kind]
		if (!validator.check(event))
			throw new Error(`Invalid creator event payload for kind ${kind}`)
		return event as never
	}

	return {
		capabilities,
		eventSchemas: eventSchemas as Schemas,
		validators: validators as ComposedEventRegistry<Schemas>['validators'],
		eventUnionSchema,
		validatedEvent,
	}
}
