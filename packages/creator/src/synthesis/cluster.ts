import { createHash } from 'node:crypto'
import type { ChapterPreview } from '@novelive/format/model'

/**
 * Synthesis step 1 (spec §4.2): deterministic alias-normalization clustering.
 *
 * Chapter previews are produced independently per chapter, so the same entity
 * surfaces under different names, titles, and short forms across the volume.
 * This module groups per-chapter entity observations into the clusters that
 * step 2 (model disambiguation) adjudicates and step 3 (per-entity card
 * authoring) consumes. Everything here is deterministic: same input, same
 * clusters, no model calls.
 *
 * Normalization is NFKC + case folding + stripping everything that is not a
 * letter or number — the matching rule the removed canonicalize/consolidate
 * stages used — so cross-chapter references written with differing
 * punctuation, width, or spacing unify.
 */

export type EntityKind = 'character' | 'location'

/** One entity mention inside one chapter preview. */
export type EntityObservation = {
	kind: EntityKind
	/** Chapter whose preview reported this mention. */
	chapterId: string
	/** Primary surface form used in this chapter. */
	name: string
	/** Alternate surface forms (titles, short names, spellings). */
	aliases: string[]
	/** Preview description text, when the chapter reader wrote one. */
	description?: string
	/** Paragraph ids of this chapter where the entity appears. */
	paragraphIds: string[]
}

/**
 * Normalize a surface form for matching: NFKC, lowercase, drop every
 * non-letter non-number character. Exported because consumers matching
 * cluster membership must apply the same rule.
 */
export function normalizeLabel(text: string): string {
	return text
		.normalize('NFKC')
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, '')
}

/**
 * Flatten stored chapter previews into per-chapter entity observations.
 * Previews stored before the `aliases` format extension simply carry no
 * aliases — clustering still unifies them by exact normalized name.
 */
export function previewEntities(
	previews: readonly Pick<
		ChapterPreview,
		'chapterId' | 'characters' | 'locations'
	>[],
): EntityObservation[] {
	const observations: EntityObservation[] = []
	for (const preview of previews)
		for (const kind of ['character', 'location'] as const) {
			const list = kind === 'character' ? preview.characters : preview.locations
			for (const entity of list)
				observations.push({
					kind,
					chapterId: preview.chapterId,
					name: entity.name,
					aliases:
						'aliases' in entity && Array.isArray(entity.aliases)
							? entity.aliases.filter(
									(alias): alias is string => typeof alias === 'string',
								)
							: [],
					...(entity.description ? { description: entity.description } : {}),
					paragraphIds: [...(entity.paragraphIds ?? [])],
				})
		}
	return observations
}

export type ClusterMember = {
	/** Index into the `observations` array passed to `clusterEntities`. */
	index: number
	chapterId: string
	name: string
	aliases: string[]
	description?: string
	paragraphIds: string[]
}

export type EntityCluster = {
	/**
	 * Stable entity id: the matched existing Bible entry id when the cluster
	 * anchored to one, otherwise a deterministic `new-<kind>-<slug>` id
	 * derived from the canonical name. Identical inputs yield identical ids.
	 */
	id: string
	kind: EntityKind
	/**
	 * Canonical surface form: the label shared by the most members, ties
	 * preferring the longest label, then earliest appearance.
	 */
	name: string
	/** Every distinct surface form across members, canonical name first. */
	labels: string[]
	members: ClusterMember[]
	/** Appearance chapters in first-observation order, deduped. */
	chapters: string[]
	/**
	 * True when the grouping is uncertain and step 2 should adjudicate it;
	 * unambiguous clusters never cost a model call.
	 */
	ambiguous: boolean
	/** Why this cluster is ambiguous, in plain terms for the prompt. */
	ambiguityReason?: string
}

/** Aggregate one cluster into the per-entity seed the card writer consumes. */
export type EntitySeed = {
	id: string
	kind: EntityKind
	name: string
	/** Every surface form except the canonical name, deduped. */
	aliases: string[]
	/** Preview descriptions in chapter order, one per contributing chapter. */
	descriptions: { chapterId: string; text: string }[]
	/** Chapter-scoped paragraph evidence in observation order, deduped. */
	evidence: { chapterId: string; paragraphId: string }[]
	/** Appearance chapters in first-observation order. */
	chapters: string[]
}

/**
 * Project a cluster into the entity seed consumed by step 3 card authoring.
 * Kept separate from the cluster type so the disambiguation pipeline can
 * pass either original or split clusters through the same projection.
 */
export function clusterSeed(cluster: EntityCluster): EntitySeed {
	// Members enter in observation order; the seed reorders both descriptions
	// and evidence into reading order so the card writer sees the entity's
	// arc as the source tells it.
	const chapterRank = new Map(
		cluster.chapters.map((chapterId, rank) => [chapterId, rank]),
	)
	const members = [...cluster.members].sort(
		(a, b) =>
			(chapterRank.get(a.chapterId) ?? cluster.chapters.length) -
				(chapterRank.get(b.chapterId) ?? cluster.chapters.length) ||
			a.index - b.index,
	)
	const descriptions: { chapterId: string; text: string }[] = []
	const evidence: { chapterId: string; paragraphId: string }[] = []
	const seenEvidence = new Set<string>()
	for (const member of members) {
		if (member.description)
			descriptions.push({
				chapterId: member.chapterId,
				text: member.description,
			})
		for (const paragraphId of member.paragraphIds) {
			const key = `${member.chapterId}:${paragraphId}`
			if (seenEvidence.has(key)) continue
			seenEvidence.add(key)
			evidence.push({ chapterId: member.chapterId, paragraphId })
		}
	}
	return {
		id: cluster.id,
		kind: cluster.kind,
		name: cluster.name,
		aliases: cluster.labels.filter(
			(label) => normalizeLabel(label) !== normalizeLabel(cluster.name),
		),
		descriptions,
		evidence,
		chapters: [...cluster.chapters],
	}
}

/**
 * Deterministic entity-id slug for a freshly discovered entity. Bible entry
 * ids must match `^[a-z0-9][a-z0-9_-]*$` — CJK canonical names never do, so
 * the slug keeps the latin-alphanumeric core of the name when it has one
 * and falls back to a short content hash otherwise. The hash is always
 * present when the name carries non-ASCII letters, because two different
 * CJK names can reduce to the same latin-less shell; readability never
 * trades against uniqueness.
 */
export function entitySlug(name: string): string {
	const folded = name.normalize('NFKC').toLowerCase()
	const ascii = folded.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
	const hasNonAsciiLetters = [...folded].some(
		(char) => (char.codePointAt(0) ?? 0) > 0x7f && /[\p{L}\p{N}]/u.test(char),
	)
	if (!hasNonAsciiLetters && ascii) return ascii
	const digest = createHash('sha256')
		.update(normalizeLabel(name))
		.digest('hex')
		.slice(0, 10)
	return ascii ? `${ascii}-x${digest}` : `x${digest}`
}

/**
 * Group entity observations into deterministic clusters.
 *
 * Union-find over normalized labels: two observations merge when they share
 * any surface form (name or alias) after normalization. `chapterOrder`
 * indexes the volume's chapters so appearance lists come out in reading
 * order regardless of observation ordering; chapters missing from it sort
 * after known ones in input order.
 *
 * Ambiguity is flagged deterministically, never resolved here:
 * - members carry two or more distinct normalized primary names that never
 *   co-occur in one chapter (possible homonyms linked by one shared form);
 * - one surface form is the primary name of some members but only an alias
 *   of others (form-of-address reuse across distinct people);
 * - no two members share a primary name at all — the tree holds together
 *   only through cross-referencing aliases (usually a genuine title chain,
 *   sometimes a wrong merge).
 *
 * `existing` — entities already in the Bible — never merge clusters; a
 * cluster touching one adopts the entry id so downstream updates target the
 * confirmed entry instead of minting a duplicate.
 */
export function clusterEntities(
	observations: readonly EntityObservation[],
	options: {
		existing?: readonly {
			kind: EntityKind
			id: string
			name: string
			aliases?: string[]
		}[]
		chapterOrder?: readonly string[]
	} = {},
): EntityCluster[] {
	const parent = observations.map((_, index) => index)
	const find = (index: number): number => {
		while (parent[index] !== index) {
			parent[index] = parent[parent[index]]
			index = parent[index]
		}
		return index
	}
	const union = (a: number, b: number) => {
		const ra = find(a)
		const rb = find(b)
		if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb)
	}

	const byLabel = new Map<string, number[]>()
	for (const [index, observation] of observations.entries()) {
		const seenHere = new Set<string>()
		for (const label of [observation.name, ...observation.aliases]) {
			const normalized = normalizeLabel(label)
			if (!normalized || seenHere.has(normalized)) continue
			seenHere.add(normalized)
			const key = `${observation.kind}:${normalized}`
			const carriers = byLabel.get(key) ?? []
			carriers.push(index)
			byLabel.set(key, carriers)
		}
	}
	for (const carriers of byLabel.values())
		for (let i = 1; i < carriers.length; i++) union(carriers[0], carriers[i])

	const existingByLabel = new Map<string, string>()
	for (const entry of options.existing ?? [])
		for (const label of [entry.name, ...(entry.aliases ?? [])]) {
			const key = `${entry.kind}:${normalizeLabel(label)}`
			if (!existingByLabel.has(key)) existingByLabel.set(key, entry.id)
		}

	// Anchoring unions: observations matching different labels of the same
	// existing entity belong together even when they share no label with
	// each other — the bible already records them as one entity. When the
	// match is wrong (a homonym borrowing a bible alias) the merged cluster
	// is exactly what step-2 disambiguation adjudicates, and a split gives
	// the non-matching group a fresh id.
	const anchorGroups = new Map<string, number[]>()
	for (const [index, observation] of observations.entries()) {
		const anchor = [observation.name, ...observation.aliases]
			.map((label) =>
				existingByLabel.get(`${observation.kind}:${normalizeLabel(label)}`),
			)
			.find((id): id is string => typeof id === 'string')
		if (!anchor) continue
		const group = anchorGroups.get(anchor) ?? []
		group.push(index)
		anchorGroups.set(anchor, group)
	}
	for (const group of anchorGroups.values())
		for (let i = 1; i < group.length; i++) union(group[0], group[i])

	const trees = new Map<number, number[]>()
	for (const [index] of observations.entries()) {
		const root = find(index)
		const members = trees.get(root) ?? []
		members.push(index)
		trees.set(root, members)
	}

	const order = new Map((options.chapterOrder ?? []).map((id, i) => [id, i]))
	const chapterRank = (chapterId: string, tiebreak: number) =>
		order.get(chapterId) ?? observations.length + tiebreak

	const clusters: EntityCluster[] = []
	for (const indices of trees.values()) {
		const kind = observations[indices[0]].kind
		const members: ClusterMember[] = indices.map((index) => {
			const observation = observations[index]
			return {
				index,
				chapterId: observation.chapterId,
				name: observation.name,
				aliases: [...observation.aliases],
				...(observation.description
					? { description: observation.description }
					: {}),
				paragraphIds: [...observation.paragraphIds],
			}
		})

		// Canonical name: prefer the longest label some member uses as its
		// primary name — full formal names are longer than the nicknames and
		// titles chapters use day to day, and the display name of a bible
		// entry should be the formal one. Ties go to the label carried by
		// more members, then earlier appearance. Only when no member's
		// primary name is usable (all normalize empty) fall back to aliases.
		const useCount = new Map<string, number>()
		const primaryCount = new Map<string, number>()
		for (const member of members) {
			const mine = new Set(
				[member.name, ...member.aliases].map(normalizeLabel).filter(Boolean),
			)
			for (const normalized of mine)
				useCount.set(normalized, (useCount.get(normalized) ?? 0) + 1)
			const primary = normalizeLabel(member.name)
			if (primary)
				primaryCount.set(primary, (primaryCount.get(primary) ?? 0) + 1)
		}
		const forms: { label: string; normalized: string }[] = []
		const seenForms = new Set<string>()
		for (const index of indices)
			for (const label of [
				observations[index].name,
				...observations[index].aliases,
			]) {
				const normalized = normalizeLabel(label)
				if (!normalized || seenForms.has(normalized)) continue
				seenForms.add(normalized)
				forms.push({ label, normalized })
			}
		const rank = (normalized: string) => ({
			count: useCount.get(normalized) ?? 0,
			primary: primaryCount.get(normalized) ?? 0,
		})
		let best: { label: string; normalized: string } | undefined
		for (const form of forms) {
			if (!best) {
				best = form
				continue
			}
			const challenger = rank(form.normalized)
			const holder = rank(best.normalized)
			// Only labels with a primary-name occurrence compete for the
			// canonical slot; among them the longest wins, then the most
			// carried. Alias-only forms rank below every primary form.
			const key = (
				entry: { primary: number; count: number },
				length: number,
			) => [
				entry.primary > 0 ? 1 : 0,
				entry.primary > 0 ? length : 0,
				entry.count,
			]
			const [ap, al, ac] = key(challenger, form.label.length)
			const [bp, bl, bc] = key(holder, best.label.length)
			if (ap > bp || (ap === bp && (al > bl || (al === bl && ac > bc))))
				best = form
		}
		const name = best?.label ?? observations[indices[0]].name

		// Ambiguity analysis.
		const primaryNames = new Map<string, number[]>()
		const aliasCarriers = new Map<string, number[]>()
		for (const member of members) {
			const primary = normalizeLabel(member.name)
			if (primary) {
				const list = primaryNames.get(primary) ?? []
				list.push(member.index)
				primaryNames.set(primary, list)
			}
			for (const alias of member.aliases) {
				const normalized = normalizeLabel(alias)
				if (!normalized || normalized === primary) continue
				const list = aliasCarriers.get(normalized) ?? []
				list.push(member.index)
				aliasCarriers.set(normalized, list)
			}
		}
		// Anchoring is computed before the doubt analysis: a cluster the bible
		// itself claims is never doubted for weak linkage — the bible is the
		// authority on identity — but co-occurrence doubt still applies,
		// because it suggests the bible alias or the preview merge is wrong.
		const anchor = indices
			.flatMap((index) =>
				[observations[index].name, ...observations[index].aliases].map(
					(label) => existingByLabel.get(`${kind}:${normalizeLabel(label)}`),
				),
			)
			.find((id): id is string => typeof id === 'string')
		const reasons: string[] = []
		if (members.length > 1 && primaryNames.size > 1) {
			// Merge evidence is graded by how the union came about:
			// (a) two members share one primary name — the same form used as
			//     the main name in two chapters; never ambiguous on its own;
			// (b) one member's primary name appears as another member's
			//     declared alias — a reader asserted the equivalence, or the
			//     short form heads an entry elsewhere; affirmative evidence;
			// (c) the shared surface form is only an alias on both sides —
			//     collision-prone ("夫人" in every household); no reader ever
			//     asserted the two entities are one.
			// Type-(c) linkage with no (a)/(b) support is the classic wrong
			// merge, so it always adjudicates. Co-occurrence is the other
			// doubt signal: chapter readers unify within their own chapter,
			// so members of one chapter carrying different primary names
			// were seen as distinct entities there.
			// Aliases that merely repeat the member's own primary name are
			// not evidence of anything and never count.
			const aliasPairs = new Set<string>()
			for (const member of members)
				for (const alias of member.aliases) {
					const normalized = normalizeLabel(alias)
					if (normalized && normalized !== normalizeLabel(member.name))
						aliasPairs.add(normalized)
				}
			const primaries = [...primaryNames.keys()]
			let affirmative = false
			for (let i = 0; i < primaries.length && !affirmative; i++)
				for (let j = i + 1; j < primaries.length && !affirmative; j++) {
					// Any member whose primary name another member declares as an
					// alias is affirmative (type-b) evidence for the merge.
					if (aliasPairs.has(primaries[i]) || aliasPairs.has(primaries[j]))
						affirmative = true
				}
			let coOccurring = false
			for (let i = 0; i < primaries.length && !coOccurring; i++)
				for (let j = i + 1; j < primaries.length && !coOccurring; j++) {
					const chaptersA = new Set(
						(primaryNames.get(primaries[i]) ?? []).map(
							(index) => observations[index].chapterId,
						),
					)
					const chaptersB = new Set(
						(primaryNames.get(primaries[j]) ?? []).map(
							(index) => observations[index].chapterId,
						),
					)
					if ([...chaptersA].some((chapter) => chaptersB.has(chapter)))
						coOccurring = true
				}
			if (coOccurring)
				reasons.push(
					`members with different primary names appear in the same chapter, where the reader treated them as distinct`,
				)
			else if (!affirmative && !anchor)
				reasons.push(
					`members are linked only through shared secondary forms; no member's primary name is another's declared alias`,
				)
		}
		const id =
			anchor ?? `new-${kind}-${entitySlug(name) || `observation-${indices[0]}`}`
		const labels = [
			name,
			...forms
				.map(({ label }) => label)
				.filter((label) => normalizeLabel(label) !== normalizeLabel(name)),
		]

		// Appearance chapters in reading order (ties: first observation order).
		const chapters = [
			...new Map(
				members.map((member, position) => [member.chapterId, position]),
			).keys(),
		].sort((a, b) => {
			const rankA = chapterRank(a, indices[0])
			const rankB = chapterRank(b, indices[0])
			return rankA - rankB
		})

		clusters.push({
			id,
			kind,
			name,
			labels: [...new Set(labels)],
			members,
			chapters,
			ambiguous: reasons.length > 0,
			...(reasons.length ? { ambiguityReason: reasons.join('; ') } : {}),
		})
	}

	// Deterministic output order: first member index of each cluster.
	clusters.sort(
		(a, b) =>
			Math.min(...a.members.map((member) => member.index)) -
			Math.min(...b.members.map((member) => member.index)),
	)
	// Stable-id collision guard: two distinct new clusters can normalize to
	// the same slug only when their canonical names differ by punctuation
	// alone; suffix the first member index so ids stay unique and stable.
	const used = new Map<string, number>()
	for (const cluster of clusters) {
		const count = used.get(cluster.id) ?? 0
		used.set(cluster.id, count + 1)
		if (count > 0)
			cluster.id = `${cluster.id}-${Math.min(...cluster.members.map((member) => member.index))}`
	}
	return clusters
}
