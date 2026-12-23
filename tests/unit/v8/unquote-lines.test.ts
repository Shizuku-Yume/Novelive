import { expect, it } from 'vitest'
import { unquoteLines } from '../../../packages/creator/src/crew/roles/writer-flow'

it('只去掉整句台词外面那层引号，旁白和句中的引用不动', () => {
	expect(
		unquoteLines(
			[
				'scene 夜',
				'subaru: 「你等着。」',
				'emilia as 银发少女: 『别动』 #1a2b',
				'subaru (inner): “糟了”',
				'subaru: 「好」是什么意思？说「好」',
				'subaru: 「好」？「不好」',
				': 「谁？」门外有人问。',
				': 「谁？」',
			].join('\n'),
		),
	).toBe(
		[
			'scene 夜',
			'subaru: 你等着。',
			'emilia as 银发少女: 别动 #1a2b',
			'subaru (inner): 糟了',
			'subaru: 「好」是什么意思？说「好」',
			'subaru: 「好」？「不好」',
			': 「谁？」门外有人问。',
			': 「谁？」',
		].join('\n'),
	)
})
