import type { LedgerNarrative, StageState } from '@novelive/format/model'
import type { CompiledScene } from '@novelive/format/script'

export function emptyLedgerNarrative(): LedgerNarrative {
	return { facts: [], injuries: [], openThreads: [] }
}

type Slot = 'left' | 'center' | 'right'
const slots: readonly string[] = ['left', 'center', 'right']

interface SpriteState {
	costume?: string
	expression?: string
}

/**
 * Replay a compiled script start-to-finish and derive the stage state at the
 * chapter end: current background plus who is on stage wearing what.
 *
 * Mirrors the compiler's own stage machine (`compile.ts`): actions carry
 * resolved asset ids of the form `character/costume/expression` (sprites) and
 * `location/variant` (backgrounds); `@hide` accepts either a slot or a
 * character id; `@face`/`@costume` apply to every slot the character occupies.
 */
export function deriveStageState(scenes: readonly CompiledScene[]): StageState {
	let background: string | undefined
	const cast = new Map<Slot, { character: string } & SpriteState>()
	const spritesOf = (character: string) =>
		[...cast.values()].filter((sprite) => sprite.character === character)
	for (const { beats } of scenes) {
		for (const beat of beats) {
			for (const action of beat.actions) {
				const asset = String(action.args.asset ?? '')
				switch (action.name) {
					case 'bg': {
						if (asset) background = asset.split('/')[0]
						break
					}
					case 'show': {
						const [character, costume, expression] = asset.split('/')
						const slot = String(action.args.slot ?? 'center') as Slot
						if (!character) break
						cast.set(slot, {
							character,
							costume: costume || undefined,
							expression: expression || undefined,
						})
						break
					}
					case 'hide': {
						const target = String(action.args.target ?? '')
						if (slots.includes(target)) cast.delete(target as Slot)
						else
							for (const [slot, sprite] of cast)
								if (sprite.character === target) cast.delete(slot)
						break
					}
					case 'face': {
						const [character, second, expression] = asset.split('/')
						for (const sprite of spritesOf(character)) {
							if (expression) {
								if (second) sprite.costume = second
								sprite.expression = expression
							} else if (second) sprite.expression = second
						}
						break
					}
					case 'costume': {
						const [character, costume] = asset.split('/')
						if (!costume) break
						for (const sprite of spritesOf(character)) {
							sprite.costume = costume
							sprite.expression = undefined
						}
						break
					}
				}
			}
		}
	}
	const byCharacter = new Map<string, StageState['present'][number]>()
	for (const sprite of cast.values()) {
		if (byCharacter.has(sprite.character)) continue
		byCharacter.set(sprite.character, {
			character: sprite.character,
			...(sprite.costume ? { costume: sprite.costume } : {}),
			...(sprite.expression ? { expression: sprite.expression } : {}),
		})
	}
	return {
		...(background ? { background } : {}),
		present: [...byCharacter.values()],
	}
}

/** Append a model-produced increment: facts dedupe, injuries update per character, threads union. */
export function mergeLedgerNarrative(
	base: LedgerNarrative,
	increment: Partial<LedgerNarrative>,
): LedgerNarrative {
	const facts = [...base.facts, ...(increment.facts ?? [])].filter(
		(fact, index, all) =>
			all.findIndex(
				(other) =>
					other.characterId === fact.characterId &&
					other.chapterId === fact.chapterId &&
					other.fact === fact.fact,
			) === index,
	)
	const injuries = [...base.injuries]
	for (const injury of increment.injuries ?? []) {
		const existing = injuries.findIndex(
			(entry) => entry.characterId === injury.characterId,
		)
		if (existing === -1) injuries.push(injury)
		else injuries[existing] = injury
	}
	return {
		facts,
		injuries,
		openThreads: [
			...new Set([...base.openThreads, ...(increment.openThreads ?? [])]),
		],
	}
}
