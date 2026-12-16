import { randomUUID } from 'node:crypto'
import { type UsagePhase, usageContext } from '../infra/usage'
import type { Project } from '../project'
import { scopedUsage } from './record.js'

export type { UsagePhase } from '../infra/usage'

export function withUsage<T>(
	project: Project,
	workId: string,
	phase: UsagePhase,
	action: () => T,
): T {
	if (
		!project.database
			.prepare('SELECT 1 FROM work WHERE work_id = ?')
			.get(workId)
	)
		return action()
	return usageContext.run(
		scopedUsage(project.database, workId, randomUUID(), phase),
		action,
	)
}

export function usagePhase<T>(phase: UsagePhase, action: () => T): T {
	const current = usageContext.getStore()
	return current ? usageContext.run({ ...current, phase }, action) : action()
}

export function usageMethods<T extends object>(
	target: T,
	project: Project,
	workId: string,
	phase: UsagePhase,
): T {
	return new Proxy(target, {
		get(object, key, receiver) {
			const value = Reflect.get(object, key, receiver)
			if (typeof value !== 'function') return value
			return (...args: unknown[]) =>
				withUsage(
					project,
					workId,
					key === 'write' ||
						key === 'review' ||
						key === 'stage' ||
						key === 'draw'
						? key
						: phase,
					() => Reflect.apply(value, object, args),
				)
		},
	})
}

export function recordImageUsage(
	model: string,
	imageCount: number,
	options?: { source?: object },
) {
	const scope = usageContext.getStore()
	scope?.recordImage(scope.phase, model, imageCount, options?.source)
}
