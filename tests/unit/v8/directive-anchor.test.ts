import {
	formatScript,
	parseScript,
	prepareStageEdit,
} from '@novelive/format/script'
import { expect, it } from 'vitest'
import { applyDirectivesToScene } from '../../../packages/creator/src/crew/tools/art/directives'

it('指令写在所填那一句之前：说这句时已经是新表情', () => {
	const { scenes } = parseScript(
		'scene 晚饭\nsource p0001-p0002\n\nyi: 仍旧只有乌鸦。 #aaaa\nchang: 哼！ #bbbb\n: 她走了出去。 #cccc\n',
	)
	const { scene, misplaced } = applyDirectivesToScene(
		scenes[0],
		[
			{ atLineId: '', op: 'bg', asset: 'hall/evening' },
			{ atLineId: '#bbbb', op: 'face', asset: 'chang/daily/angry' },
			{ atLineId: 'cccc', op: 'hide', target: 'chang' },
		],
		false,
	)
	expect(misplaced).toBe(0)
	expect(
		scene.lines.map((line) => (line.type === 'action' ? line.name : line.id)),
	).toEqual(['bg', 'aaaa', 'face', 'bbbb', 'hide', 'cccc'])
})

it('拒绝猜测看清面容的时机，不让旧遮光指令留在重排场景中', () => {
	const { scenes } = parseScript(
		'scene 门口\nsource p0001\n@shadow guest on\n: 脚步声。 #aaaa\n@shadow guest off\n: 门开了。 #bbbb\n',
	)
	const cue = {
		op: 'shadow',
		mode: 'off',
		target: 'guest',
		atLineId: 'cccc',
	} as const
	expect(() => applyDirectivesToScene(scenes[0], [cue], false)).toThrow(
		'不在本场',
	)
	const { scene } = applyDirectivesToScene(scenes[0], [], true)
	expect(formatScript([scene])).not.toContain('@shadow')
	const unplaced = applyDirectivesToScene(
		scene,
		[{ ...cue, atLineId: 'aaaa' }],
		false,
	)
	expect(() => prepareStageEdit([scene], 0, unplaced.scene, [])).toThrow(
		'找不到 guest',
	)
})

it('同一句既放 CG 又收起时留着 CG，分开写的照常收', () => {
	const { scenes } = parseScript(
		'scene 射箭\nsource p0001-p0001\n\n: 羿松手放箭。 #aaaa\n: 箭中了。 #bbbb\n',
	)
	const cgs = (closeAt: string) =>
		applyDirectivesToScene(
			scenes[0],
			[
				{ atLineId: 'aaaa', op: 'cg', asset: 'cg-shot' },
				{ atLineId: closeAt, op: 'cg', asset: 'none' },
			],
			false,
		).scene.lines.flatMap((l) => (l.type === 'action' ? [l.args.asset] : []))
	expect(cgs('aaaa')).toEqual(['cg-shot'])
	expect(cgs('bbbb')).toEqual(['cg-shot', 'none'])
})
