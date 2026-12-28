import { nameplate, type Scene } from '@novelive/format/script'
import type { GlossaryEntry, ResolvedBible } from '../bible'
import type { DomainProject } from '../project'

type Rule = {
	name: string
	original?: string
	term?: GlossaryEntry
	from: number
}

/** 别名也可能是揭晓前的称呼。只拿它关联术语，不把整张别名表当作替换表。 */
export function nameplateRules(
	project: Pick<DomainProject, 'database'>,
	workId: string,
	bible: Pick<ResolvedBible, 'character' | 'glossary'>,
) {
	const order = new Map(
		project.database
			.prepare(
				'SELECT chapter_id,seq FROM chapter WHERE work_id=? AND participates_in_adaptation=1',
			)
			.all(workId)
			.map((c) => [String(c.chapter_id), Number(c.seq)]),
	)
	const start = (id?: string) => (id ? (order.get(id) ?? Infinity) : 0)
	const owners = new Map<string, string | null>()
	const people = new Map(bible.character.map((c) => [c.id, c]))
	for (const c of bible.character) {
		for (const name of [c.name, c.originalName, ...(c.aliases ?? [])]) {
			if (!name) continue
			const other = owners.get(name)
			owners.set(name, other === undefined || other === c.id ? c.id : null)
		}
	}
	const terms = new Map<string, GlossaryEntry | null>()
	for (const term of bible.glossary) {
		if (term.conflict || !term.original || !term.written.trim()) continue
		const category = term.category.trim()
		const personal =
			/^(?:(?:人物|角色|人|姓)名?|キャラクター(?:名)?|person(?:al name)?|character(?: name)?|name)$/iu.test(
				category,
			)
		if (
			!personal &&
			!/^(?:专名|專名|专有名词|專有名詞|固有名詞|统一写法|統一寫法|proper (?:noun|name))$/iu.test(
				category,
			)
		)
			continue
		const source = owners.get(term.original)
		const target = owners.get(term.written)
		if (source === null || (source && target && source !== target)) continue
		const id = source ?? target
		if (!id) continue
		const person = people.get(id)
		if (!person) continue
		// 同一称呼可能还被收进地名或物件术语。只凭别名关联时需有明确的人名依据。
		if (
			term.written !== person.name &&
			term.original !== person.name &&
			term.original !== person.originalName &&
			!personal
		)
			continue
		if (!source && term.written !== person.name) continue
		if (
			person.addresses?.some((a) => a.name === term.original) &&
			term.original !== person.originalName
		)
			continue
		const previous = terms.get(id)
		terms.set(
			id,
			previous === undefined ||
				(previous?.original === term.original &&
					previous.written === term.written)
				? term
				: null,
		)
	}
	const rules = new Map<string, Rule>()
	for (const c of bible.character) {
		const term = terms.get(c.id)
		if (term === null || c.conflict || (!term && !c.originalName)) continue
		const target = term?.written ?? c.name
		if (!target.trim() || /[:\r\n]| · 〔|\(inner\)$/.test(target)) continue
		rules.set(c.id, {
			name: c.name,
			original: c.originalName,
			term,
			from: Math.max(
				start(c.firstSeenChapter),
				start(c.revealedChapter),
				start(term?.firstSeenChapter),
				start(term?.revealedChapter),
			),
		})
	}
	// 用稳定的说话人编号查译名。设定改名后，不能让自动写入的旧译名变成永久别名。
	return {
		rules,
		order,
		speakerNames(
			chapterId: string,
			published?: Readonly<Record<string, string>>,
		) {
			const seq = order.get(chapterId) ?? 0
			const names: Record<string, string> = published ? { ...published } : {}
			for (const { id, name } of bible.character) {
				if (published && !Object.hasOwn(published, id)) continue
				const rule = rules.get(id)
				names[id] = rule?.term && seq >= rule.from ? rule.term.written : name
			}
			return names
		},
	}
}

/** 按播放器的别名优先级核对，只换解析器确认的说话人前缀，冒号起的原字节不动。 */
export function normalizeNameplates(
	source: string,
	scenes: readonly Scene[],
	rules: ReadonlyMap<string, Rule>,
	seq: number,
	onChange?: (
		speaker: string,
		from: string,
		to: string,
		glossary: boolean,
	) => void,
) {
	let rows: string[] | undefined
	for (const scene of scenes) {
		for (const line of scene.lines) {
			if (line.type !== 'text' || !line.speaker || !line.alias) continue
			const rule = rules.get(line.speaker)
			if (!rule || seq < rule.from) continue
			const { name, original, term } = rule
			const from = line.alias
			const to = term?.written ?? name
			if (
				from === to ||
				(from !== name && from !== original && from !== term?.original)
			)
				continue
			const label = line.voiceSource
				? nameplate({
						voiceSource: { source: line.voiceSource.source, fallback: to },
					})
				: undefined
			const prefix =
				line.speaker +
				(line.kind === 'inner' ? ' (inner)' : '') +
				(label ? ` as ${label}` : '')
			rows ??= source.split(/(\r\n?|\n)/)
			const i = (line.line - 1) * 2
			const raw = rows[i]
			rows[i] =
				raw.slice(0, line.col - 1) + prefix + raw.slice(raw.indexOf(':'))
			onChange?.(line.speaker, from, to, !!term)
		}
	}
	return rows ? rows.join('') : source
}
