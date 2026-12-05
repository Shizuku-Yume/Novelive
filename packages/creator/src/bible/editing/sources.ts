import { createHash } from 'node:crypto'
import { projectFiles } from '@novelive/format/model'
import { ChatStore, type ProposalSource } from '../../chat/store'
import type { CommandInput, Proposal } from '../../contract'
import type { Project } from '../../project'
import { synthesisFiles } from '../../synthesis'
import { existing, type readBible } from '../../synthesis/patch'
import { prepareBiblePatch } from './patch'

type Bible = Awaited<ReturnType<typeof readBible>>
type Kind = keyof Bible
type Payload = Extract<Proposal['payload'], { kind: 'bible' | 'glossary' }>
const scope = { level: 'series' } as const

export function sourceRevision(value: unknown) {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function proposalRestriction(
	payload: Payload,
	bible: Bible,
	chapters: ReadonlySet<string>,
): string | undefined {
	try {
		prepareBiblePatch(bible, payload, chapters)
	} catch (error) {
		return error instanceof Error ? error.message : String(error)
	}
}

export function fileFor(kind: Kind, id: string) {
	switch (kind) {
		case 'character':
			return projectFiles.character(scope, id).path
		case 'location':
			return projectFiles.location(scope, id).path
		case 'relation':
			return projectFiles.relations(scope).path
		case 'timeline':
			return projectFiles.timeline(scope).path
		case 'foreshadowing':
			return projectFiles.foreshadowing(scope).path
		case 'style':
			return projectFiles.style(scope).path
		case 'glossary':
			return projectFiles.glossary(scope).path
	}
}

export async function sourceIsCurrent(
	project: Project,
	source: ProposalSource,
) {
	const body = await existing(() => project.readFile(source.path))
	if (!body) return false
	const value = JSON.parse(body.toString('utf8'))
	return source.entry
		? value.entries.some(
				(entry: { id: string }) =>
					entry.id === source.entry?.id &&
					sourceRevision(entry) === source.revision,
			)
		: sourceRevision(value) === source.revision
}

export function basesAreCurrent(
	bible: Bible,
	bases: NonNullable<ProposalSource['bases']>,
) {
	return bases.every(
		({ kind, id, revision }) =>
			kind in bible &&
			sourceRevision(bible[kind as Kind].filter((entry) => entry.id === id)) ===
				revision,
	)
}

export async function proposalActionability(
	project: Project,
	proposal: Proposal,
	bible: Bible,
	chapters: ReadonlySet<string>,
	source?: ProposalSource,
): Promise<
	| { canApprove: true }
	| { canApprove: false; status: 'stale' | 'restricted'; reason: string }
> {
	const payload = proposal.payload
	if (payload.kind !== 'bible' && payload.kind !== 'glossary')
		return {
			canApprove: false,
			status: 'restricted',
			reason: '不是设定或术语候选。',
		}
	if (source && !(await sourceIsCurrent(project, source)))
		return {
			canApprove: false,
			status: 'stale',
			reason: '候选来源已被替换或移除，请查看新的综合候选；仍可拒绝此候选。',
		}
	if (source && !source.bases)
		return {
			canApprove: false,
			status: 'stale',
			reason: '候选已过期：缺少可信的原始条目快照，请重新提出。',
		}
	if (
		source?.bases
			? !basesAreCurrent(bible, source.bases)
			: sourceRevision(bible) !== payload.expectedRevision
	)
		return {
			canApprove: false,
			status: 'stale',
			reason: '候选已过期：目标条目已变更，请重新提出；已确认内容保持不变。',
		}
	const reason = proposalRestriction(payload, bible, chapters)
	return reason
		? { canApprove: false, status: 'restricted', reason }
		: { canApprove: true }
}

export async function bridgeBibleSources(
	project: Project,
	input: CommandInput<'bible.get'>,
	bible: Bible,
	chapterIds: string[],
) {
	const files = synthesisFiles(input.volumeId)
	const result = await existing(() => project.read(files.result))
	const store = new ChatStore(project.database, input.workId)
	// Display names for human-readable prompts (D1): entity name / glossary
	// term when present, never raw internal ids. Conflict entries written by
	// `update`/`delete` operations against confirmed content always carry the
	// name fields; additions may lack them and fall back to a generic label.
	function displayName(kind: string, entry: unknown): string {
		const record = entry as Record<string, unknown>
		if (kind === 'glossary') {
			const written = typeof record.written === 'string' ? record.written : ''
			const original =
				typeof record.original === 'string' ? record.original : ''
			if (original && written && original !== written)
				return `${original} → ${written}`
			if (written) return written
			if (original) return original
			return '未命名术语'
		}
		if (kind === 'relation') {
			// Relation entries carry endpoint ids, not names: resolve each side
			// against the committed bible, falling back to a generic label —
			// never the raw internal id.
			const side = (id: unknown): string => {
				if (typeof id !== 'string' || !id) return '未命名角色'
				for (const character of bible.character)
					if (character.id === id && character.name) return character.name
				return '未命名角色'
			}
			return `${side(record.from)} → ${side(record.to)}`
		}
		if (typeof record.name === 'string' && record.name) return record.name
		if (typeof record.event === 'string' && record.event) return record.event
		if (typeof record.description === 'string' && record.description) {
			const description = record.description.trim()
			if (kind === 'style')
				return description ? `画风 · ${description}` : '画风'
			if (description) return description
		}
		if (kind === 'character') return '未命名角色'
		if (kind === 'style') return '画风'
		return '未命名条目'
	}
	function opName(op: string): string {
		switch (op) {
			case 'add':
				return '新增'
			case 'delete':
				return '删除'
			default:
				return '更新'
		}
	}
	function record(
		source: ProposalSource,
		key: string,
		prompt: string,
		payload: Payload,
		baseline: ProposalSource['bases'],
	) {
		const id = `bible-source:${sourceRevision([input.workId, input.volumeId, source, key])}`
		const targets =
			payload.kind === 'bible'
				? payload.changes.map(({ kind, entry }) => ({ kind, id: entry.id }))
				: payload.changes.map(({ id }) => ({ kind: 'glossary', id }))
		// The per-entry snapshot is the reconciliation currency: each target
		// entry's revision as the proposal's author saw it. Entries absent
		// from the baseline did not exist then (empty-slice revision).
		const bases = baseline
			? targets.map(
					({ kind, id }) =>
						baseline.find((base) => base.kind === kind && base.id === id) ?? {
							kind,
							id,
							revision: sourceRevision([]),
						},
				)
			: undefined
		store.recordStandaloneProposal(
			{
				id,
				workId: input.workId,
				sessionId: null,
				prompt,
				status: 'pending',
				chapterIds,
				payload,
			},
			{ ...source, bases },
		)
	}
	if (result) {
		const expectedRevision = result.bibleRevision ?? 'unversioned-synthesis'
		// Per-entry provenance: the snapshot the synthesis recorded at
		// publication (baseVersion 1) is the only trusted base — there is no
		// whole-bible hash comparison anywhere. Each conflict targets specific
		// entries; approval stays possible exactly while those entries still
		// match their recorded per-entry revisions, so an unrelated edit
		// elsewhere in the bible no longer revokes trust for untouched
		// entries. Results written before per-entry provenance existed carry
		// no trustworthy per-entry base (the whole-block hash was the only
		// evidence, and it was all-or-nothing), so they bridge without bases
		// and surface as stale — the creator re-proposes against the current
		// bible instead of resurrecting an unverifiable snapshot.
		const baseline = result.quarantined
			? undefined
			: result.baseVersion === 1
				? result.bibleBase
				: undefined
		const source = { path: files.result.path, revision: sourceRevision(result) }
		for (const change of result.conflicts) {
			if (change.op === 'none') continue
			const key = `${change.kind}/${change.entry.id}`
			record(
				source,
				`${key}/${sourceRevision(change)}`,
				`综合冲突：${displayName(change.kind, change.entry)} · ${opName(change.op)}`,
				{
					kind: 'bible',
					volumeId: input.volumeId,
					expectedRevision,
					changes: [change],
				},
				baseline,
			)
		}
		for (const entry of result.glossaryConflicts) {
			const key = `glossary/${entry.id}`
			record(
				source,
				`${key}/${sourceRevision(entry)}`,
				`综合冲突：${displayName('glossary', entry)} · 更新`,
				{
					kind: 'glossary',
					volumeId: input.volumeId,
					expectedRevision,
					changes: [entry],
				},
				baseline,
			)
		}
	}
	// Legacy cleanup (D1): works synthesized before conflict-only bridging
	// carry pending `bible-source:` proposals that merely mirror non-conflicting
	// candidate entries (the old fan-out loop created one per candidate).
	// Conflict-sourced proposals keep their target ids in the synthesis result,
	// so anything pointing at a plain candidate is obsolete: auto-reject it.
	// Resolution writes the row once, so repeated bible.get calls are
	// idempotent and never thrash.
	const conflictTargets = new Set<string>()
	if (result) {
		for (const change of result.conflicts)
			conflictTargets.add(`${change.kind}/${change.entry.id}`)
		for (const entry of result.glossaryConflicts)
			conflictTargets.add(`glossary/${entry.id}`)
	}
	// Entries quarantined in the committed bible itself (conflict-marker shadow
	// candidates) are conflicts even when the synthesis result is missing.
	for (const kind of Object.keys(bible) as Kind[])
		for (const entry of bible[kind])
			if (typeof entry.conflict === 'string' && entry.conflict !== '')
				conflictTargets.add(`${kind}/${entry.id}`)
	const stale = project.database
		.prepare(
			`SELECT proposal_id AS id, payload AS data FROM proposal
			WHERE work_id = ? AND status = 'pending' AND proposal_id LIKE 'bible-source:%'`,
		)
		.all(input.workId) as unknown as { id: string; data: string }[]
	for (const row of stale) {
		let parsed: {
			payload?: Extract<Proposal['payload'], { kind: 'bible' | 'glossary' }>
			source?: ProposalSource
		}
		try {
			parsed = JSON.parse(String(row.data))
		} catch {
			continue
		}
		const payload = parsed.payload
		if (!payload || (payload.kind !== 'bible' && payload.kind !== 'glossary'))
			continue
		if (payload.volumeId !== input.volumeId) continue
		const targets =
			payload.kind === 'bible'
				? payload.changes.map((change) => `${change.kind}/${change.entry.id}`)
				: payload.changes.map((entry) => `glossary/${entry.id}`)
		// The discriminator is structural: the removed fan-out loop was the only
		// bridge that recorded per-entry file sources (`source.entry`); genuine
		// conflict proposals point at the synthesis result file instead. Anything
		// with a per-entry source is legacy whatever state the entry is in now —
		// the conflict-target guard protects true conflicts that happen to share
		// the id.
		const isLegacy =
			parsed.source?.entry !== undefined &&
			targets.length === 1 &&
			!conflictTargets.has(targets[0])
		if (isLegacy) {
			const { proposal } = store.proposal(row.id)
			store.resolve(proposal, 'rejected', '候选条目无需确认，此提议已自动清理')
		}
	}
}
