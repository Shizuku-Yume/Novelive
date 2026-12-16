import { actionNames, parseScript } from '@novelive/format/script'
import type { DraftContent } from '../../contract'
import type { RewriteProposal } from '../../contract/editor'
import type { DomainProject } from '../project'
import { invalid } from '../rework'

type Hunk = RewriteProposal['hunks'][number]
const idSuffix = /\s+#([0-9a-f]{4})$/
const stale = (message: string) => ({ code: 'stale_revision', message })

export async function pickedRewrite(
	p: DomainProject,
	workId: string,
	chapterId: string,
	rows: { sceneId: string; nvs: string }[],
	pick: NonNullable<DraftContent['rewrite']>,
) {
	const { itemId, hunkIds, sceneId } = pick
	const read = () =>
		p.database
			.prepare(
				"SELECT json_extract(payload,'$.proposalId') id FROM pending_action WHERE work_id=? AND chapter_id=? AND scene_id=? AND pending_id=? AND kind='rewrite'",
			)
			.get(workId, chapterId, sceneId, itemId)?.id
	const id = String(read())
	if (!/^[0-9a-f-]{36}$/i.test(id)) invalid('找不到待选改写。')
	const path = 'source/production/rewrites/' + id + '.json'
	const { proposal, nvs } = JSON.parse((await p.readFile(path)).toString()) as {
		proposal: RewriteProposal
		nvs: string
	}
	if (
		proposal.proposalId !== id ||
		proposal.chapterId !== chapterId ||
		proposal.workId !== workId ||
		proposal.sceneId !== sceneId ||
		rows.find((r) => r.sceneId === sceneId)?.nvs !== nvs
	)
		invalid('改写依据已变更，请重新对照。')
	const selected = proposal.hunks.filter((h) => hunkIds.includes(h.id))
	if (selected.length !== hunkIds.length) invalid('勾选项不属于本次改写。')
	const changed = applyHunks(nvs, selected)
	return {
		path,
		rows: rows.map((r) =>
			r.sceneId === sceneId ? { sceneId, nvs: changed } : r,
		),
		consume() {
			if (read() !== id) invalid('该改写已处理。')
			p.database
				.prepare('DELETE FROM pending_action WHERE work_id=? AND pending_id=?')
				.run(workId, itemId)
			p.database
				.prepare(
					"UPDATE proposal SET summary_json=json_remove(summary_json,'$.rewrite') WHERE work_id=? AND json_extract(summary_json,'$.rewrite.proposalId')=?",
				)
				.run(workId, id)
		},
	}
}
/**
 * Validates one inserted directive line at the format layer: unknown commands
 * and malformed arguments are rejected with the parser's own diagnostic, so a
 * corrupt rewrite application can never write unplayable NVS into a published
 * chapter. Asset references and speakers are validated by the full compile in
 * `replaceScene` right after.
 */
function validateDirectiveLines(lines: readonly string[]) {
	const directives = lines.filter((line) => line.trim().startsWith('@'))
	if (!directives.length) return
	const probe = parseScript(
		`scene probe\nsource p0001\n${directives.join('\n')}\n: 探针\n`,
	)
	const error = probe.diagnostics.find(
		({ code }) => code === 'E_COMMAND' || code === 'E_ARGUMENT',
	)
	if (error)
		throw {
			code: 'invalid_config',
			message: `重写差异里有无效的演出指令：${error.message}`,
		}
}

function isActionLine(raw: string) {
	const match = /^@([^\s]+)(?:\s+|$)/.exec(raw.trim())
	if (!match) return false
	const name = match[1]
	if (name === 'wait' || name === 'caption') return false
	return (actionNames as readonly string[]).includes(name)
}

/**
 * Applies rewrite hunks to the scene NVS. Text lines with `#id` suffixes
 * locate exactly as before; removing a text line also removes the contiguous
 * directive block directly above it (its beat dies with it). Id-less lines in
 * hunk streams are stage directives: they skip positioning (removal is
 * handled by the beat logic) and insert verbatim. `directiveBeat` hunks
 * replace the contiguous directive block above their anchor line after
 * verifying the block still matches the hunk's `before` content.
 */
export function applyHunks(nvs: string, hunks: readonly Hunk[]) {
	for (const hunk of hunks) validateDirectiveLines(hunk.after)
	const newline = nvs.includes('\r\n') ? '\r\n' : '\n'
	const raw = nvs.split(/\r?\n/)
	const index = new Map<string, number>()
	for (const [i, line] of raw.entries()) {
		const id = line.trim().match(idSuffix)?.[1]
		if (id) index.set(id, i)
	}
	const at = (id: string) => {
		const position = index.get(id)
		if (position === undefined) throw stale('剧本行已改变，请重新生成重写。')
		return position
	}
	const removed = new Set<number>()
	const inserts = new Map<number, string[]>()
	const insertAt = (position: number, lines: readonly string[]) => {
		if (!lines.length) return
		inserts.set(position, [...(inserts.get(position) ?? []), ...lines])
	}
	/** Contiguous directive block directly above `position`, bottom-up scan. */
	const directiveBlock = (position: number) => {
		const block: number[] = []
		for (let i = position - 1; i >= 0 && isActionLine(raw[i]); i--)
			block.unshift(i)
		return block
	}
	const end = raw.findLastIndex((line) => line.trim()) + 1
	for (const hunk of hunks) {
		if (hunk.directiveBeat !== undefined) {
			// Stage-direction hunk: replace the directive block of one beat (or of
			// the end-of-scene block when `directiveBeat` is null) after verifying
			// the block is unchanged since the rewrite was generated.
			const blockPositions =
				hunk.directiveBeat === null
					? (() => {
							const last = raw.findLastIndex((line) => line.trim())
							const block: number[] = []
							for (let i = last; i >= 0 && isActionLine(raw[i]); i--)
								block.unshift(i)
							return block
						})()
					: directiveBlock(at(hunk.directiveBeat))
			const current = blockPositions.map((position) => raw[position].trim())
			const expected = hunk.before.map((line) => line.trim())
			if (
				current.length !== expected.length ||
				current.some((line, index) => line !== expected[index])
			)
				throw stale('演出指令已改变，请重新生成重写。')
			for (const position of blockPositions) removed.add(position)
			const target =
				blockPositions[0] ??
				(hunk.directiveBeat === null ? end : at(hunk.directiveBeat))
			insertAt(target, hunk.after)
			continue
		}
		// Directives listed in the hunk's `before` are exactly the ones the
		// rewrite removed or changed — removal must cover only those, never the
		// whole block above the dying line: unchanged staging the rewrite kept
		// (and therefore stripped from the hunk streams) survives a partial
		// application instead of vanishing with the replaced line.
		const beforeDirectives = new Set(
			hunk.before
				.filter((line) => line.match(idSuffix) === null)
				.map((line) => line.trim()),
		)
		const positions = hunk.before.flatMap((line) => {
			const id = line.match(idSuffix)?.[1]
			// Directive lines in `before` carry no id: their removal is implicit
			// in the beat removal of their text line, they never position anything.
			if (id === undefined) return []
			const position = at(id)
			removed.add(position)
			for (const directive of directiveBlock(position))
				if (beforeDirectives.has(raw[directive].trim())) removed.add(directive)
			return [position]
		})
		const first = index.values().next().value
		// A scene-start insertion (afterLineId null) belongs before the first
		// beat *including its stage directions*: the directive block directly
		// above the first id-bearing line precedes it in playback order, so a
		// new leading beat must splice ahead of that block, never between the
		// directives and their text line.
		const start =
			first !== undefined ? (directiveBlock(first)[0] ?? first) : end
		const fallback =
			hunk.afterLineId !== null ? at(hunk.afterLineId) + 1 : start
		// Replacements take the removed lines' places so stage cues between them stay put.
		for (const [k, line] of hunk.after.entries()) {
			const target = positions.length
				? positions[Math.min(k, positions.length - 1)]
				: fallback
			insertAt(target, [line])
		}
	}
	const output: string[] = []
	for (let i = 0; i <= raw.length; i++) {
		output.push(...(inserts.get(i) ?? []))
		if (i < raw.length && !removed.has(i)) output.push(raw[i])
	}
	return output.join(newline)
}
