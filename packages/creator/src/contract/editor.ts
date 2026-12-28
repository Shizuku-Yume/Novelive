import {
	arr,
	bool,
	int,
	lit,
	map,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import {
	assetId,
	assetRegistrySchema,
	biblePatchSchema,
	characterSchema,
	entityId,
	foreshadowingEntrySchema,
	glossaryEntrySchema,
	glossaryPatchSchema,
	lineId,
	locationSchema,
	paragraphId,
	relationSchema,
	sceneId,
	styleSchema,
	timelineEntrySchema,
	workSettingsSchema,
} from '@novelive/format/model'
import { decisionRefSchema } from './refs'
import { sourceCitationSchema } from './source'

const bibleProposalPayloadSchema = union([
	obj({
		kind: lit('bible'),
		volumeId: entityId,
		expectedRevision: str({ minLength: 1 }),
		changes: biblePatchSchema,
	}),
	obj({
		kind: lit('glossary'),
		volumeId: entityId,
		expectedRevision: str({ minLength: 1 }),
		changes: glossaryPatchSchema,
	}),
])

export const proposalSchema = obj({
	workId: entityId,
	id: str({ minLength: 1 }),
	sessionId: nullable(str({ minLength: 1 })),
	prompt: str({ minLength: 1 }),
	chapterIds: arr(entityId, { uniqueItems: true }),
	payload: bibleProposalPayloadSchema,
	status: oneOf(['pending', 'approved', 'rejected']),
	feedback: opt(str()),
})
export type Proposal = Static<typeof proposalSchema>

// 目标/修订/改写基础件已移入 './shared'（叶子模块，打破 editor↔chat 的
// schema 循环）；此处原样再导出，既有引用方不受影响。
import {
	chapterTarget,
	type RewriteProposal,
	type RewriteRequest,
	revisionSchema,
	rewriteProposalSchema,
	rewriteRequestSchema,
	sceneTarget,
	workTarget,
} from './shared'

export {
	chapterTarget,
	type RewriteProposal,
	type RewriteRequest,
	revisionSchema,
	rewriteProposalSchema,
	rewriteRequestSchema,
	sceneTarget,
	workTarget,
}

const text = str({ minLength: 1 })
const nvsLine = str({ minLength: 1, pattern: '^[^\\r\\n]+$' })

const openEditor = { ...chapterTarget, editorId: text }
const versioned = { expectedRevision: revisionSchema }
export const lineEdit = union([
	obj({ kind: lit('text'), lineId, previous: nvsLine, next: nvsLine }),
	obj({ kind: lit('expression'), lineId, previous: assetId, next: assetId }),
	// Insert one new script line after `afterLineId` (null = top of the
	// scene body). `text` is the raw NVS line without a sentence id; the
	// backend allocates one for textual lines and writes it into the script,
	// keeping line ids stable across sessions.
	obj({
		kind: lit('insert'),
		afterLineId: nullable(lineId),
		lineId: str(),
		text: nvsLine,
	}),
	obj({ kind: lit('delete'), lineId }),
	// Move a contiguous block of lines (ids in source order, anchor line
	// last; single-line moves carry just `[lineId]`) to directly after
	// `afterLineId` (null = top of the scene body).
	obj({
		kind: lit('move'),
		lineId,
		afterLineId: nullable(lineId),
		block: arr(lineId, { minItems: 1, uniqueItems: true }),
	}),
])
const paragraph = obj({
	id: paragraphId,
	text: str(),
	citation: opt(sourceCitationSchema),
})
const scene = obj({
	citation: opt(sourceCitationSchema),
	sceneId,
	sourceIds: arr(paragraphId, { uniqueItems: true }),
	nvs: text,
})
export const proposedMarkSchema = obj({
	name: str({ minLength: 1, pattern: '^[a-z][a-z0-9_-]*$' }),
	css: str(),
	perChar: bool(),
})
export type ProposedMarkDto = Static<typeof proposedMarkSchema>
const markSuggestion = obj({
	id: text,
	name: text,
	css: str(),
	perChar: bool(),
})
const chapterSnapshot = obj({
	...chapterTarget,
	revision: revisionSchema,
	title: text,
	paragraphs: arr(paragraph),
	scenes: arr(scene),
	markSuggestions: arr(markSuggestion),
})
const ruleTarget = union([
	obj({ scope: lit('work') }),
	obj({ scope: lit('chapter'), chapterId: entityId }),
])
const candidate = obj({ id: text, cachePath: text })
const imageRevision = { ...workTarget, assetId, ...versioned }

/** A finished rewrite the creator has not applied or discarded yet. */
const pendingRewrite = obj({
	kind: lit('rewrite'),
	pendingId: text,
	chapterId: entityId,
	sceneId,
	instruction: text,
	createdAt: text,
	hunks: int({ minimum: 1 }),
	proposal: rewriteProposalSchema,
})
/** A finished candidate set the creator has not picked from or discarded yet. */
const pendingCandidates = obj({
	kind: lit('candidates'),
	pendingId: text,
	assetId,
	instruction: opt(text),
	createdAt: text,
	// minItems 1: externally losing files of a paid set must not destroy the
	// survivors — the row stays offered with exactly what still exists.
	candidates: arr(candidate, { minItems: 1 }),
})
const pendingResult = union([pendingRewrite, pendingCandidates])
export type PendingResult = Static<typeof pendingResult>

const bibleCategory = oneOf([
	'characters',
	'locations',
	'relations',
	'timeline',
	'foreshadowing',
	'styles',
	'glossary',
])

export const editorCommands = {
	'editor.open': {
		input: obj(chapterTarget),
		output: obj({
			editorId: text,
			chapter: chapterSnapshot,
			registry: assetRegistrySchema,
			speakerNames: map(str()),
			music: opt(map(str())),
			musicTitles: opt(map(str())),
			settings: workSettingsSchema,
			settingsRevision: revisionSchema,
		}),
	},
	'editor.close': { input: obj(openEditor), output: obj({ closed: bool() }) },
	'editor.editLine': {
		input: obj({ ...openEditor, sceneId, ...versioned, edit: lineEdit }),
		output: chapterSnapshot,
	},
	// Several line edits in one atomic save against one expectedRevision:
	// either every edit applies (in order, each against the result of the
	// previous) or the chapter file is untouched. Edits may span scenes of
	// the chapter; each entry carries its own sceneId.
	'editor.editLines': {
		input: obj({
			...openEditor,
			...versioned,
			edits: arr(obj({ sceneId, edit: lineEdit }), { minItems: 1 }),
		}),
		output: chapterSnapshot,
	},
	'editor.snapshot': {
		input: obj(chapterTarget),
		output: obj({
			chapter: chapterSnapshot,
			settings: workSettingsSchema,
			settingsRevision: revisionSchema,
		}),
	},
	'editor.retrySync': {
		input: obj(chapterTarget),
		output: obj({ playable: bool() }),
	},
	'editor.saveRules': {
		input: obj({
			...workTarget,
			...versioned,
			target: ruleTarget,
			previous: arr(text),
			next: arr(text),
		}),
		output: obj({ revision: revisionSchema, rules: arr(text) }),
	},
	'editor.resolveMark': {
		input: obj({
			...openEditor,
			...versioned,
			suggestionId: text,
			decision: oneOf(['accept', 'reject']),
		}),
		output: chapterSnapshot,
	},
	'editor.rewriteScene': {
		input: rewriteRequestSchema,
		output: rewriteProposalSchema,
	},
	'editor.applyRewrite': {
		input: obj({
			...sceneTarget,
			proposalId: text,
			...versioned,
			hunkIds: arr(text, { minItems: 1, uniqueItems: true }),
		}),
		output: chapterSnapshot,
	},
	'editor.imageRevision': {
		input: obj({ ...workTarget, assetId }),
		output: obj({ revision: revisionSchema }),
	},
	'editor.regenerateImage': {
		input: obj({
			...imageRevision,
			instruction: opt(text),
			count: int({ minimum: 1 }),
		}),
		output: union([
			obj({ status: lit('applied'), revision: revisionSchema }),
			obj({
				status: lit('candidates'),
				candidates: arr(candidate, { minItems: 2 }),
				// The pending-result row this set is tracked under (absent when the
				// regeneration runs inside a chat approval, which has its own
				// lifecycle); the UI uses it to discard an unpicked set honestly.
				pendingId: opt(text),
			}),
		]),
	},
	'editor.selectImage': {
		input: obj({ ...imageRevision, candidateId: text }),
		output: obj({ revision: revisionSchema }),
	},
	// Finished rewrite proposals and image candidate sets that outlived their
	// modal (IPC-02): the creator navigated away mid-run or closed the result
	// view without deciding. Listing them lets the editor re-attach; discarding
	// removes the persisted proposal/candidate files.
	'editor.pendingResults': {
		input: obj({ ...workTarget, chapterId: opt(entityId) }),
		output: obj({ results: arr(pendingResult) }),
	},
	'editor.discardPending': {
		input: obj({ ...workTarget, pendingId: text }),
		output: obj({ discarded: bool() }),
	},
	'bible.get': {
		input: obj({ ...workTarget, volumeId: entityId }),
		output: obj({
			revision: revisionSchema,
			characters: arr(characterSchema),
			locations: arr(locationSchema),
			relations: arr(relationSchema),
			timeline: arr(timelineEntrySchema),
			foreshadowing: arr(foreshadowingEntrySchema),
			styles: arr(styleSchema),
			glossary: arr(glossaryEntrySchema),
			proposalIds: arr(text, { uniqueItems: true }),
			// 内嵌待定候选（D3）：与 proposalIds 同序同长的完整候选对象
			// （即 proposal.get 的返回形状），配套 proposalActions 的动作性
			// 信息一次读全，消除按条 proposal.get 的 N+1 往返。
			proposals: arr(proposalSchema),
			// 有待决冲突候选指向的条目数（跨全部分类含术语，按条目计）。
			conflictCount: int({ minimum: 0 }),
			// status 为 candidate 且无冲突的条目数（跨全部分类含术语）；
			// 与 conflictCount 互斥：冲突候选只计入 conflictCount。
			unreviewedCount: int({ minimum: 0 }),
			proposalActions: map(
				obj({
					canApprove: bool(),
					reason: opt(text),
					status: opt(oneOf(['stale', 'restricted'])),
				}),
			),
			// Background preparation (preview/synthesis) state of this work,
			// mirrored from the production snapshot so the bible page can show
			// live progress without a second subscription.
			preparation: opt(obj({ running: bool(), detail: opt(text) })),
			// The work's own volume: the bible page's default when no volume
			// parameter is given.
			defaultVolumeId: entityId,
		}),
	},
	// Source paragraphs behind bible occurrence refs (UX overhaul): the
	// occurrence popover quotes one paragraph with its immediate neighbors.
	// Refs that vanished since the occurrence list was built are skipped
	// silently; results preserve input order.
	'bible.sourceParagraphs': {
		input: obj({
			...workTarget,
			refs: arr(obj({ chapterId: entityId, paragraphId }), {
				minItems: 1,
				maxItems: 20,
			}),
		}),
		output: obj({
			paragraphs: arr(
				obj({
					chapterId: entityId,
					paragraphId,
					chapterIndex: int({ minimum: 0 }),
					chapterTitle: str(),
					text: str(),
					before: opt(str()),
					after: opt(str()),
					hasScript: bool(),
				}),
			),
		}),
	},
	// 批量确认候选（D2）：一次加锁把一批无冲突 candidate 条目提升为
	// confirmed，写盘原子化，只发一个 bible.changed（reason: 'confirm'）。
	// `entries` 给出显式清单（此时忽略 `category`）；省略 `entries` 时按
	// `category` 过滤，两者都省略则确认本卷全部分类（含术语）的无冲突候选。
	// 有未决冲突候选指向的条目不确认，记入 skippedConflictIds（仅条目 id）。
	'bible.confirmBatch': {
		input: obj({
			...workTarget,
			volumeId: entityId,
			expectedRevision: revisionSchema,
			entries: opt(
				arr(obj({ kind: bibleCategory, id: entityId }), { minItems: 1 }),
			),
			category: opt(bibleCategory),
		}),
		output: obj({
			revision: revisionSchema,
			confirmedCount: int({ minimum: 0 }),
			skippedConflictIds: arr(text),
		}),
	},
} as const

export const markProposalCommands = {
	'editor.proposeMarks': {
		input: obj({
			...chapterTarget,
			marks: arr(proposedMarkSchema, { minItems: 1 }),
			reason: opt(text),
		}),
		output: obj({
			proposalId: text,
			itemId: text,
			decisionRef: decisionRefSchema,
			markSuggestions: arr(markSuggestion),
		}),
	},
} as const
