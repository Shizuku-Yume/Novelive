import {
	dispatchExecutions,
	type ExecutionDemand,
	recordExecution,
} from './dispatch'
import { type AuditedFileProject, writeAuditedFiles } from './files'

export type DomainWrite<T> = {
	files: Iterable<readonly [string, string | Uint8Array | null]>
	signal?: AbortSignal
	/** 只读复核准备阶段选中的范围和版本；不符时抛错，整批不写。 */
	precondition?: () => void
	/** 仅在已提交后逐项报告未交付的文件并继续；未提供时仍抛出原错误。 */
	onPendingMaterialization?: (path: string) => void
	record: () => T
	executions?: readonly ExecutionDemand[]
	dispatch?: (executionId: string) => void | Promise<void>
	emit?: (result: T) => void | Promise<void>
}

/** record 内的修订、投影和执行需求与文件意图同生共灭；任何外部动作都不持有写事务。 */
export async function commitDomainWrite<T>(
	project: AuditedFileProject,
	write: DomainWrite<T>,
): Promise<T> {
	const result = await writeAuditedFiles(
		project,
		write.files,
		(intents) => {
			const value = write.record()
			if (write.executions) {
				const ids = intents.map((intent) => intent.id)
				for (const demand of write.executions)
					recordExecution(project.database, demand, ids)
			}
			write.signal?.throwIfAborted()
			return value
		},
		false,
		() => {
			write.signal?.throwIfAborted()
			write.precondition?.()
		},
		write.onPendingMaterialization,
	)
	if (write.executions) {
		const ready = dispatchExecutions(
			project.database,
			write.executions.map((demand) => demand.executionId),
		)
		for (const executionId of ready) await write.dispatch?.(executionId)
	}
	await write.emit?.(result)
	return result
}
