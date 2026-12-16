import { AsyncLocalStorage } from 'node:async_hooks'
import type { ProductionUsage } from '../../contract/usage'

export type UsagePhase = ProductionUsage['phase']
export type UsageReceipt = (
	counts: Partial<
		Pick<
			ProductionUsage,
			'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'imageCount'
		>
	>,
) => void

/** Request-local recording; the caller supplies the owner and persistence. */
export interface UsageScope {
	phase: UsagePhase
	begin(
		phase: UsagePhase,
		model: string,
		kind: ProductionUsage['kind'],
		source?: object,
	): UsageReceipt
	recordImage(
		phase: UsagePhase,
		model: string,
		imageCount: number,
		source?: object,
	): void
}

export const usageContext = new AsyncLocalStorage<UsageScope>()

export function beginContextUsage(
	model: string,
	kind: ProductionUsage['kind'],
	source?: object,
) {
	const scope = usageContext.getStore()
	return scope?.begin(scope.phase, model, kind, source)
}
