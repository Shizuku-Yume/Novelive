import { expect, it } from 'vitest'
import { mergePlayerPreferences } from '../../packages/ui/src/features/playback/controller'

it('keeps stored lighting, font and paper when F and skip change before config.get returns', () => {
	const saved = {
		characterLighting: false,
		dialogueStyle: 'paper',
		fontSize: 32,
		fullscreen: false,
		skipRead: false,
	}
	expect(mergePlayerPreferences(saved, { skipRead: true }, true)).toEqual({
		...saved,
		fullscreen: true,
		skipRead: true,
	})
	expect(
		mergePlayerPreferences(saved, { characterLighting: true }, true),
	).toEqual({
		...saved,
		fullscreen: true,
		characterLighting: true,
	})
})
