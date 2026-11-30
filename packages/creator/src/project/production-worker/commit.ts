import { projectFiles } from '@novelive/format/model'
import { withResourceLock } from '../../editor/history/storage'
import {
	prepareMarkSuggestions,
	replaceMarkSuggestions,
} from '../../editor/marks'
import type { ProposedMark } from '../../pipeline/writing/marks'
import type { StepContext } from '../../scheduler/chapter'
import { encodeProjectDocument } from '../index'
import {
	commitProductionCheckpoint,
	productionDraftPath as draft,
} from '../production-checkpoint'
import type { closeLedger } from './ledger'
import type { WorkerState } from './state'

/**
 * Chapter commit wiring: draft script, continuity ledger and mark suggestions
 * land through the two-phase production checkpoint when a scheduler attempt
 * carries one, or as direct project writes otherwise.
 */
export async function commitChapter(
	state: WorkerState,
	ctx: StepContext,
	inputRevision: string,
	script: string,
	ledger: Awaited<ReturnType<typeof closeLedger>>['ledger'],
	marks?: readonly ProposedMark[],
	preserveLedger = false,
) {
	const { project, volumeId, work } = state
	const ledgerFile = projectFiles.ledger(ctx.chapterId)
	const files = new Map<string, string | Uint8Array | null>([
		[draft(ctx.chapterId), script],
	])
	if (ledger)
		files.set(ledgerFile.path, encodeProjectDocument(ledgerFile, ledger))
	else if (!preserveLedger) files.set(ledgerFile.path, null)
	await withResourceLock(
		project,
		[`chapter:${ctx.chapterId}`, `settings:${work.workId}`],
		async () => {
			ctx.signal.throwIfAborted()
			if (ctx.attempt) {
				await commitProductionCheckpoint(
					project,
					ctx.attempt,
					inputRevision,
					files,
					marks === undefined
						? { stage: 'review' }
						: {
								stage: 'write',
								marks: await prepareMarkSuggestions(
									project,
									volumeId,
									ctx,
									marks,
								),
							},
					ctx.signal,
				)
			} else {
				for (const [path, content] of files)
					if (content === null) await project.removeFile(path)
					else await project.writeFile(path, content)
				if (marks !== undefined)
					await replaceMarkSuggestions(project, volumeId, ctx, marks)
			}
		},
	)
}
