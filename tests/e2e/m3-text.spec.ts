import { expect, test } from '@playwright/test'
import { textTiming } from '../../packages/player/src/text/timing'

test('M3 text typography timing units: empty, instant, nested speed and pauses', () => {
	expect(textTiming([], 30)).toEqual({ delays: [], trailingPause: 0 })
	expect(textTiming([{ type: 'text', text: '春🌸' }], 0)).toEqual({
		delays: [0, 0],
		trailingPause: 0,
	})
	expect(
		textTiming(
			[
				{ type: 'pause', seconds: 0.2 },
				{ type: 'open', name: 'speed', argument: '2' },
				{ type: 'text', text: '春' },
				{ type: 'open', name: 'speed', argument: '3' },
				{ type: 'text', text: '天' },
				{ type: 'close', name: 'speed' },
				{ type: 'close', name: 'speed' },
				{ type: 'text', text: '。' },
				{ type: 'pause', seconds: 1 },
			],
			60,
		),
	).toEqual({ delays: [230, 10, 60], trailingPause: 1000 })
})
