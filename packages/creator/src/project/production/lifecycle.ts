import { fail } from './fail'
import type { ProductionHost } from './types'

/**
 * Service-lifecycle leaf operations over the host: busy propagation, the
 * shutdown gate and the job registry. They import nothing from the domain
 * modules, so they sit below every domain module in the import graph.
 */
export function publishBusy(host: ProductionHost) {
	host.active(
		!host.shutdown.signal.aborted &&
			(host.loading > host.awaitingVisual || host.workQueue.busy),
	)
}

export function checkOpen(host: ProductionHost) {
	if (host.shutdown.signal.aborted) fail('cancelled', '创作服务正在关闭')
}

export function runJob<T>(
	host: ProductionHost,
	operation: () => Promise<T>,
): Promise<T> {
	checkOpen(host)
	const job = operation().finally(() => host.jobs.delete(job))
	host.jobs.add(job)
	return job
}
