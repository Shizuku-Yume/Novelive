import type { Character } from '@novelive/format/model'
import type { SpokenLine, World } from './book'
import { characterText } from './book'

const EXAMPLES = 6
const GREETINGS = 3

const quote = (text: string) =>
	/^[「『“"‘(（]/u.test(text) ? text : `「${text}」`

const isLine = (line: SpokenLine, id: string) =>
	!line.narration && line.speaker === id

/** 剧本里别人说一句、他接一句的真实对话，均匀取几组。 */
export function examples(world: World, id: string) {
	const found: string[] = []
	for (const { lines } of world.scenes)
		for (let i = 1; i < lines.length; i++) {
			const before = lines[i - 1]
			if (!isLine(lines[i], id) || before.narration || before.speaker === id)
				continue
			const replies: string[] = []
			while (i < lines.length && isLine(lines[i], id))
				replies.push(quote(lines[i++].text))
			found.push(
				`<START>\n{{user}}: ${quote(before.text)}\n{{char}}: ${replies.join('\n')}`,
			)
		}
	const step = Math.max(1, found.length / EXAMPLES)
	return Array.from(
		{ length: Math.min(EXAMPLES, found.length) },
		(_, i) => found[Math.floor(i * step)],
	).join('\n')
}

/** 每章挑他真正参与的一场，从他第一次开口的那一段当开场白；只插过一两句话的场次留到没得选时。 */
function greetings(world: World, id: string) {
	const names = new Map(world.bible.character.map((c) => [c.id, c.name]))
	const seen = new Set<string>()
	const found: string[] = []
	const talkative = world.scenes.filter(
		({ lines }) => lines.filter((line) => isLine(line, id)).length >= 3,
	)
	for (const { chapterId, lines } of talkative.length
		? talkative
		: world.scenes) {
		if (seen.has(chapterId) || found.length === GREETINGS) continue
		const at = lines.findIndex((line) => isLine(line, id))
		if (at < 0) continue
		seen.add(chapterId)
		let end = at + 1
		while (end < lines.length && isLine(lines[end], id)) end++
		found.push(
			lines
				.slice(Math.max(0, at - 4), end)
				.map((line) =>
					line.narration
						? line.text
						: `${
								line.speaker === id
									? '{{char}}'
									: (line.alias ??
										names.get(line.speaker ?? '') ??
										line.speaker ??
										'')
							}：${quote(line.text)}`,
				)
				.join('\n\n'),
		)
	}
	return found
}

/** Character Card V3；`spec` 换成 V2 时字段是同一份的子集。 */
export function characterCard(world: World, character: Character) {
	const [first = '', ...alternate] = greetings(world, character.id)
	const now = Math.floor(Date.now() / 1000)
	const data = {
		name: character.name,
		description: characterText({ ...character, personality: undefined }),
		personality: character.personality ?? '',
		scenario: world.title ? `《${world.title}》` : '',
		first_mes: first,
		mes_example: examples(world, character.id),
		creator_notes: '',
		system_prompt: '',
		post_history_instructions: '',
		alternate_greetings: alternate,
		tags: world.title ? [world.title] : [],
		creator: '',
		character_version: '1.0',
		extensions: {},
		character_book: {
			name: world.title,
			extensions: {},
			entries: world.entries
				.filter((entry) => entry.id !== `character:${character.id}`)
				.map((entry, id) => ({
					id,
					keys: entry.keys,
					secondary_keys: [],
					name: entry.name,
					comment: entry.name,
					content: entry.content,
					constant: entry.keys.length === 0,
					selective: false,
					enabled: true,
					insertion_order: 100,
					case_sensitive: false,
					use_regex: false,
					position: 'before_char' as const,
					extensions: { match_whole_words: false },
				})),
		},
	}
	return {
		v2: { spec: 'chara_card_v2', spec_version: '2.0', data },
		v3: {
			spec: 'chara_card_v3',
			spec_version: '3.0',
			data: {
				...data,
				group_only_greetings: [],
				creation_date: now,
				modification_date: now,
			},
		},
	}
}
