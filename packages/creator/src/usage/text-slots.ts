import type { PreflightSlot } from '../config/preflight'
import type { TextSlot } from '../config/schema'

/** The slot values the usage table accepts: the four core text slots plus the image slot. */
export type UsageSlot = TextSlot | 'image'

export const textUsageSlots = new WeakMap<object, UsageSlot>()

/**
 * Connection identity attached to a resolved connection object at the config
 * layer and copied onto the built pi-ai model, so the usage rows a stream
 * records can name the connection that served them: the provider display name
 * (or legacy-slot host) plus a human label of the concrete connection.
 */
export type UsageConnection = {
	providerName: string | null
	connection: string
}

export const usageConnections = new WeakMap<object, UsageConnection>()

/**
 * Whether the model a stream ran on carried a real catalog price (per-token
 * rates), attached where the catalog entry is known. Rows recorded for a
 * model without this marker are honestly unpriced: their cost columns stay
 * empty no matter what the provider reported, because there is no rate card
 * to interpret them against.
 */
export const usagePricing = new WeakMap<object, boolean>()

/**
 * Production/chat role a connection was resolved for, attached at the config
 * layer so a structured invalid-config throw deep in the pipeline can still
 * name the role (CFG-5). Slot alone cannot: several roles share one slot.
 */
export const usageRoles = new WeakMap<
	object,
	{ role: string; slot: PreflightSlot }
>()

export function withTextSlot<T extends object>(
	connection: T,
	slot: UsageSlot,
	usage?: UsageConnection,
	role?: string,
): T {
	textUsageSlots.set(connection, slot)
	if (usage) usageConnections.set(connection, usage)
	if (role) usageRoles.set(connection, { role, slot })
	return connection
}

/** Copy slot, role and connection identity when one object is built from another. */
export function inheritUsageIdentity<T extends object>(from: object, to: T): T {
	const slot = textUsageSlots.get(from)
	if (slot) textUsageSlots.set(to, slot)
	const connection = usageConnections.get(from)
	if (connection) usageConnections.set(to, connection)
	const role = usageRoles.get(from)
	if (role) usageRoles.set(to, role)
	return to
}
