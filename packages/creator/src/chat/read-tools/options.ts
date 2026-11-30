import type { Project } from '../../project'
import type { SourceIndex } from '../../source-index'
import type { ReadBible } from '../read-tools-bible'

/* Chat read-only tools (spec §4.7). Design rules:
 * - verb_noun names; descriptions say when to use and when not to;
 * - parameters take ids, never large payloads;
 * - output is compact, id-anchored text with a `cursor` for paging;
 * - errors are actionable ("id not found, similar: …").
 * Every tool is read-only and re-callable: the loop may stub older tool
 * results out of the context, so nothing here may have side effects. */

export interface ReadToolsOptions {
	project: Project
	workId: string
	volumeId: string
	sourceIndex: SourceIndex
	/** Read bible entries through the cached helper in read-tools-bible. */
	bible: ReadBible
	/** Whether the chat connection accepts image content; resolved lazily per call. */
	vision?: () => Promise<boolean>
}
