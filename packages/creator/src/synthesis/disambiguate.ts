import {
	arr,
	int,
	obj,
	oneOf,
	opt,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import {
	type AgentContext,
	AgentRunError,
	type AgentSpec,
	loadPrompt,
	pool,
	runStructured,
} from '../agent/index.js'
import { SpendBudgetError } from '../usage/spend'
import {
	type ClusterMember,
	type EntityCluster,
	type EntityKind,
	entitySlug,
	normalizeLabel,
} from './cluster.js'

/**
 * Synthesis step 2 (spec §4.2): entity disambiguation of ambiguous clusters.
 *
 * Deterministic clustering (step 1) merges on shared surface forms; when the
 * merge evidence is weak the cluster is flagged `ambiguous` and adjudicated
 * here by one `runStructured` call per cluster, concurrently through a lane
 * pool. The model sees only the cluster's own members — names, descriptions,
 * chapter placement, and the preview evidence snippets — and returns a
 * merge/split verdict with reasons and the evidence it relied on.
 *
 * The verdict applies deterministically: a split rebuilds one sub-cluster
 * per group with fresh stable ids derived from each group's canonical name;
 * a merge confirms the original cluster. Unambiguous clusters pass through
 * untouched and never cost a model call. Model failures (escalated, policy
 * blocked) keep the original merged cluster — a wrong merge is recoverable
 * downstream, a dropped entity is not.
 */

export type EvidenceExcerpt = {
	paragraphId: string
	/** Excerpt text — a few hundred characters suffice to judge identity. */
	text: string
}

export type DisambiguationInput = {
	language: string
	workId?: string
	volumeId: string
	/** Reading-order index of the volume's chapters, for chapter placement. */
	chapterOrder: readonly string[]
	/**
	 * Evidence excerpts for one member, built by the caller from the source
	 * text. A member belongs to exactly one chapter, so excerpts key on the
	 * paragraph id alone; the verdict cites them as chapterId + paragraphId
	 * pairs. The paragraphs offered here are the only evidence the verdict
	 * can reference — pick the member's most distinctive paragraphs, not
	 * necessarily the first, and ground the text in what the source says,
	 * never in memory of the story.
	 */
	excerpts: (member: ClusterMember) => readonly EvidenceExcerpt[]
}

export type DisambiguationResult = {
	/** Final clusters in deterministic order, splits applied. */
	clusters: EntityCluster[]
	/** One entry per adjudicated cluster, for trace and tests. */
	verdicts: {
		clusterId: string
		outcome: 'merged' | 'split' | 'kept-on-failure'
		reason?: string
		/** Paragraph citations the verdict rested on, when it succeeded. */
		evidence?: { chapterId: string; paragraphId: string }[]
	}[]
}

const citation = obj(
	{ chapterId: str({ minLength: 1 }), paragraphId: str({ minLength: 1 }) },
	{ open: true },
)
const group = obj(
	{
		/** Member indexes (1-based, as listed in the input) forming one entity. */
		members: arr(int({ minimum: 1 }), { minItems: 1 }),
		canonicalName: str({ minLength: 1 }),
		reason: str({ minLength: 1 }),
		evidence: arr(citation),
	},
	{ open: true },
)
const verdictSchema = obj(
	{
		verdict: oneOf(['merge', 'split'] as const),
		canonicalName: str({ minLength: 1 }),
		reason: str({ minLength: 1 }),
		evidence: arr(citation),
		groups: opt(arr(group, { minItems: 2 })),
	},
	{ open: true },
)
type Verdict = Static<typeof verdictSchema>

type VerdictInput = {
	language: string
	volumeId: string
	clusterId: string
	kind: EntityKind
	ambiguityReason: string
	members: {
		index: number
		name: string
		aliases: string[]
		chapterId: string
		chapterPosition: number
		description?: string
	}[]
	excerpts: {
		member: number
		chapterId: string
		paragraphId: string
		text: string
	}[]
}

const disambiguatePrompt = loadPrompt('synthesis.disambiguate')
function verdictSpec(): Omit<AgentSpec<VerdictInput, Verdict>, 'scope'> {
	return {
		prompt: disambiguatePrompt.ref,
		role: 'main',
		finishTool: {
			name: 'submit_disambiguation',
			description:
				'Submit the identity verdict for this entity cluster: one entity (merge) or several distinct entities (split).',
		},
		system: (input) => [
			{
				title: 'role',
				body: disambiguatePrompt.render({ language: input.language }),
			},
		],
		context: (input) => [
			{
				type: 'text',
				text: [
					`Entity cluster under review (kind: ${input.kind}, volume: ${input.volumeId}).`,
					`Why deterministic clustering is uncertain: ${input.ambiguityReason}`,
					'',
					'Members (index: name — chapter, position in reading order):',
					...input.members.map((member) =>
						[
							`${member.index}: ${JSON.stringify(member.name)}` +
								(member.aliases.length
									? ` (also: ${member.aliases.map((alias) => JSON.stringify(alias)).join(', ')})`
									: '') +
								` — chapter ${member.chapterId}, position ${member.chapterPosition}`,
							member.description
								? `    preview note: ${member.description}`
								: '',
						]
							.filter(Boolean)
							.join('\n'),
					),
					'',
					'Evidence excerpts (cite them as chapterId + paragraphId):',
					...input.excerpts.map(
						(excerpt) =>
							`[${excerpt.chapterId} ${excerpt.paragraphId}] (member ${excerpt.member}) ${excerpt.text}`,
					),
				].join('\n'),
			},
		],
		task: () =>
			'Judge whether these members are one entity or several, and submit the verdict through the submit_disambiguation tool.',
		tools: [],
		output: verdictSchema,
		verify: (output, input) => {
			const knownEvidence = new Set(
				input.excerpts.map(
					(excerpt) => `${excerpt.chapterId}:${excerpt.paragraphId}`,
				),
			)
			const unknownCitations = (
				citations: readonly { chapterId: string; paragraphId: string }[],
			) =>
				citations.filter(
					(citation) =>
						!knownEvidence.has(`${citation.chapterId}:${citation.paragraphId}`),
				)
			const memberCount = input.members.length
			const rejected: { item: unknown; pointer: string; reason: string }[] = []
			// The verdict is one semantic object, but arrays merge by
			// concatenation across submissions: citations that failed validation
			// must be stripped from the accepted part, or a resubmission would
			// carry the phantom references forward into the merged result.
			const badEvidence = unknownCitations(output.evidence)
			if (badEvidence.length)
				rejected.push({
					item: badEvidence,
					pointer: '/evidence',
					reason: `citations not among the evidence excerpts: ${badEvidence
						.map((citation) => `${citation.chapterId} ${citation.paragraphId}`)
						.join(', ')}; cite only the excerpts above`,
				})
			const accepted: Verdict = {
				...output,
				evidence: output.evidence.filter(
					(citation) =>
						!badEvidence.some(
							(bad) =>
								bad.chapterId === citation.chapterId &&
								bad.paragraphId === citation.paragraphId,
						),
				),
				groups: undefined,
			}
			if (output.verdict === 'split') {
				const groups = output.groups
				const problems: string[] = []
				if (!groups || groups.length < 2)
					problems.push('a split verdict requires at least two groups')
				else {
					const assigned = new Map<number, number>()
					for (const [g, entry] of groups.entries()) {
						for (const member of entry.members) {
							if (member < 1 || member > memberCount)
								problems.push(
									`group ${g + 1} references member ${member}, outside 1–${memberCount}`,
								)
							else if (assigned.has(member))
								problems.push(
									`member ${member} appears in both group ${assigned.get(member)} and group ${g + 1}`,
								)
							else assigned.set(member, g + 1)
						}
						const badGroupEvidence = unknownCitations(entry.evidence)
						if (badGroupEvidence.length)
							problems.push(
								`group ${g + 1} cites paragraphs not among the evidence excerpts: ${badGroupEvidence
									.map(
										(citation) =>
											`${citation.chapterId} ${citation.paragraphId}`,
									)
									.join(', ')}`,
							)
					}
					for (let member = 1; member <= memberCount; member++)
						if (!assigned.has(member))
							problems.push(`member ${member} is not assigned to any group`)
				}
				if (problems.length)
					rejected.push({
						item: groups,
						pointer: '/groups',
						reason: problems.join('; '),
					})
				else accepted.groups = groups
			}
			if (rejected.length) return { accepted, rejected }
			return { accepted: output, rejected }
		},
		budget: { turns: 2, softAt: 1 },
		onExhausted: 'escalate',
		cacheScope: 'key',
	}
}

/**
 * Rebuild one sub-cluster from a split group. The group keeps the parent id
 * only when its canonical name matches the parent's — it is the continuation
 * of the entity the parent represented (relevant when the parent anchored to
 * an existing Bible entry). Every other group is a newly separated entity
 * and gets a fresh deterministic `new-` id; collisions within one verdict
 * are suffixed by the group's smallest member index.
 */
function splitCluster(
	parent: EntityCluster,
	members: ClusterMember[],
	canonicalName: string,
	usedIds: ReadonlySet<string>,
	chapterOrder: readonly string[],
): EntityCluster {
	const order = new Map(chapterOrder.map((id, i) => [id, i]))
	const sorted = [...members].sort((a, b) => a.index - b.index)
	const inheritsParent =
		normalizeLabel(parent.name) === normalizeLabel(canonicalName)
	let id = inheritsParent
		? parent.id
		: `new-${parent.kind}-${entitySlug(canonicalName) || `group-${Math.min(...sorted.map((member) => member.index))}`}`
	if (usedIds.has(id))
		id = `${id}-${Math.min(...sorted.map((member) => member.index))}`
	const labels: string[] = []
	const seen = new Set<string>()
	for (const label of [
		canonicalName,
		...sorted.flatMap((member) => [member.name, ...member.aliases]),
	]) {
		const normalized = normalizeLabel(label)
		if (!normalized || seen.has(normalized)) continue
		seen.add(normalized)
		labels.push(label)
	}
	const chapters = [...new Set(sorted.map((member) => member.chapterId))].sort(
		(a, b) =>
			(order.get(a) ?? Number.MAX_SAFE_INTEGER) -
				(order.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b),
	)
	return {
		id,
		kind: parent.kind,
		name: canonicalName,
		labels,
		members: sorted,
		chapters,
		ambiguous: false,
	}
}

/**
 * Adjudicate the ambiguous clusters concurrently. `concurrency` bounds the
 * lane pool (text default 6). The caller owns the `AgentContext` — model,
 * stream, journal database — exactly like the preview stage does, so run
 * journal reuse applies per cluster: a volume rerun re-adjudicates only
 * clusters whose input changed.
 */
export async function disambiguateClusters(
	clusters: readonly EntityCluster[],
	input: DisambiguationInput,
	ctx: AgentContext,
	options: {
		concurrency?: number
		onUnitOutcome?: (
			outcome: 'ok' | 'degraded' | 'error',
			error?: unknown,
		) => void
	} = {},
): Promise<DisambiguationResult> {
	const lanes = pool(Math.max(1, Math.floor(options.concurrency ?? 6)))
	const chapterPosition = new Map(
		input.chapterOrder.map((chapterId, index) => [chapterId, index + 1]),
	)
	const verdicts: DisambiguationResult['verdicts'] = []
	const resolved = new Map<string, EntityCluster[]>()

	await Promise.all(
		clusters.map(async (cluster) => {
			if (!cluster.ambiguous) {
				resolved.set(cluster.id, [cluster])
				return
			}
			const members = cluster.members.map((member, position) => ({
				index: position + 1,
				name: member.name,
				aliases: member.aliases,
				chapterId: member.chapterId,
				chapterPosition:
					chapterPosition.get(member.chapterId) ??
					input.chapterOrder.length + 1,
				...(member.description ? { description: member.description } : {}),
			}))
			// Up to three excerpts per member keep the request small while
			// covering distinct chapters; verdict evidence cites these by
			// chapterId/paragraphId, so surplus excerpts would only dilute the
			// citable set.
			const excerpts: VerdictInput['excerpts'] = []
			for (const [position, member] of cluster.members.entries())
				for (const excerpt of input.excerpts(member).slice(0, 3))
					excerpts.push({
						member: position + 1,
						chapterId: member.chapterId,
						paragraphId: excerpt.paragraphId,
						text: excerpt.text,
					})
			let result: Awaited<
				ReturnType<typeof runStructured<VerdictInput, Verdict>>
			>
			try {
				result = await lanes.run(() =>
					runStructured(
						{
							...verdictSpec(),
							scope: {
								...(input.workId !== undefined ? { workId: input.workId } : {}),
								stage: 'synthesis',
								key: `synthesis-disambiguate:${input.volumeId}:${cluster.id}`,
							},
						},
						{
							language: input.language,
							volumeId: input.volumeId,
							clusterId: cluster.id,
							kind: cluster.kind,
							ambiguityReason: cluster.ambiguityReason ?? '',
							members,
							excerpts,
						},
						ctx,
					),
				)
			} catch (error) {
				if (ctx.signal?.aborted) throw error
				if (error instanceof AgentRunError && error.kind === 'cancelled')
					throw error
				let current: unknown = error
				while (current instanceof Error) {
					if (
						current.name === 'AbortError' ||
						current instanceof SpendBudgetError
					)
						throw error
					current = current.cause
				}
				options.onUnitOutcome?.('error', error)
				verdicts.push({
					clusterId: cluster.id,
					outcome: 'kept-on-failure',
					reason: error instanceof Error ? error.message : String(error),
				})
				resolved.set(cluster.id, [cluster])
				return
			}
			if (result.status === 'escalated' || result.status === 'policy_blocked') {
				options.onUnitOutcome?.('degraded')
				verdicts.push({
					clusterId: cluster.id,
					outcome: 'kept-on-failure',
					reason:
						result.status === 'escalated' ? result.reason : 'policy blocked',
				})
				resolved.set(cluster.id, [cluster])
				return
			}
			const verdict = result.value
			if (
				verdict.verdict === 'merge' ||
				!verdict.groups ||
				verdict.groups.length < 2
			) {
				options.onUnitOutcome?.('ok')
				verdicts.push({
					clusterId: cluster.id,
					outcome: 'merged',
					reason: verdict.reason,
					evidence: verdict.evidence,
				})
				const confirmed: EntityCluster = {
					...cluster,
					name: verdict.canonicalName || cluster.name,
					ambiguous: false,
				}
				delete confirmed.ambiguityReason
				resolved.set(cluster.id, [confirmed])
				return
			}
			// Split: groups reference 1-based positions into cluster.members.
			const usedIds = new Set<string>()
			const parts: EntityCluster[] = []
			for (const group of verdict.groups) {
				const membersOfGroup = group.members
					.map((position) => cluster.members[position - 1])
					.filter((member): member is ClusterMember => member !== undefined)
				if (!membersOfGroup.length) continue
				const part = splitCluster(
					cluster,
					membersOfGroup,
					group.canonicalName,
					usedIds,
					input.chapterOrder,
				)
				usedIds.add(part.id)
				parts.push(part)
			}
			if (parts.length < 2) {
				options.onUnitOutcome?.('degraded')
				verdicts.push({
					clusterId: cluster.id,
					outcome: 'kept-on-failure',
					reason: 'split verdict produced fewer than two valid groups',
				})
				resolved.set(cluster.id, [cluster])
				return
			}
			options.onUnitOutcome?.('ok')
			verdicts.push({
				clusterId: cluster.id,
				outcome: 'split',
				reason: verdict.reason,
				evidence: verdict.evidence,
			})
			resolved.set(cluster.id, parts)
		}),
	)

	const final: EntityCluster[] = []
	for (const cluster of clusters)
		for (const part of resolved.get(cluster.id) ?? [cluster]) final.push(part)
	// Id uniqueness insurance across the whole volume: clusterEntities
	// dedupes within its own output, but a split can in principle mint an id
	// another cluster already carries. Anchor ids (existing bible entries)
	// never collide by construction — they are unique upstream — so only
	// fresh `new-` ids need the deterministic member-index suffix.
	const seenIds = new Set<string>()
	for (const cluster of final) {
		if (!seenIds.has(cluster.id)) {
			seenIds.add(cluster.id)
			continue
		}
		if (!cluster.id.startsWith('new-'))
			throw new Error(
				`Disambiguation produced two clusters for bible entry ${cluster.id}; refusing to merge downstream`,
			)
		let suffix = Math.min(...cluster.members.map((member) => member.index))
		let candidate = `${cluster.id}-${suffix}`
		while (seenIds.has(candidate)) candidate = `${cluster.id}-${++suffix}`
		cluster.id = candidate
		seenIds.add(candidate)
	}
	final.sort(
		(a, b) =>
			Math.min(...a.members.map((member) => member.index)) -
			Math.min(...b.members.map((member) => member.index)),
	)
	verdicts.sort(
		(a, b) =>
			clusters.findIndex((cluster) => cluster.id === a.clusterId) -
			clusters.findIndex((cluster) => cluster.id === b.clusterId),
	)
	return { clusters: final, verdicts }
}
