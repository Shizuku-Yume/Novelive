import type { ScreeningFinding } from '@novelive/creator/contract'

export type AnchoredFinding = ScreeningFinding & { lineIds: string[] }

// The server key fingerprints the adjoining beats too. It is correct for a
// dismissal but changes on unrelated edits and cannot identify a queue slot.
export function findingId(f: AnchoredFinding) {
	return JSON.stringify([
		f.sceneId,
		f.lineIds,
		f.kind,
		f.subject,
		f.probe,
		f.narration,
	])
}

type Priority = 'required' | 'possible' | 'sample'
export function priority(f: ScreeningFinding): Priority {
	if (f.kind === 'state' || f.kind === 'misattributed') return 'required'
	return f.kind === 'sample' ? 'sample' : 'possible'
}

export function orderedFindings(
	findings: AnchoredFinding[],
	ignored: string[],
) {
	const held = new Set(ignored)
	const groups: Record<Priority, AnchoredFinding[]> = {
		required: [],
		possible: [],
		sample: [],
	}
	for (const finding of findings) {
		if (!held.has(finding.key)) groups[priority(finding)].push(finding)
	}
	return [...groups.required, ...groups.possible, ...groups.sample]
}

type Resolution =
	| { status: 'missing' | 'changed' | 'clear'; finding?: undefined }
	| { status: 'present'; finding: ScreeningFinding }

export function resolveFinding(
	original: AnchoredFinding,
	findings: ScreeningFinding[],
	lines?: Map<string, number>,
): Resolution {
	const first = lines?.get(original.from)
	const last = lines?.get(original.through)
	if (!lines || !first || !last || first > last) return { status: 'missing' }
	if (original.lineIds.some((id, i) => lines.get(id) !== first + i))
		return { status: 'changed' }
	// A grouped issue may split or merge when a neighbouring line is fixed.
	// Never widen the original selection to a newly adjoining problem.
	for (const item of findings) {
		if (
			item.sceneId !== original.sceneId ||
			item.kind !== original.kind ||
			item.subject !== original.subject ||
			item.probe !== original.probe
		)
			continue
		const start = lines.get(item.from)
		const end = lines.get(item.through)
		if (!start || !end || start > last || end < first) continue
		if (start < first || end > last) return { status: 'changed' }
		return { status: 'present', finding: item }
	}
	return { status: 'clear' }
}
