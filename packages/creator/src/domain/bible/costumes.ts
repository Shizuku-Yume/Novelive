import type { Character } from '@novelive/format/model'

/** 只有事件造型时也不能凭空补出一套 default 立绘。 */
export function eventOnlyLook(character: Character, outfit: string) {
	const looks = character.costumes
	if (!looks?.length) return false
	return (
		looks.find((look) => look.id === outfit)?.eventOnly ??
		(outfit === 'default' && looks.every((look) => look.eventOnly))
	)
}
