import type { Character } from '@novelive/format/model'
import { expect, it } from 'vitest'
import { depictedCharacters } from '../../../packages/creator/src/crew/tools/art'

const person = (id: string, name: string, aliases: string[] = []) =>
	({ id, name, aliases, status: 'confirmed' }) as Character
const cast = [person('subaru', '菜月昴'), person('felt', '菲鲁特·范', ['小鲁'])]
const ids = (rows: Character[]) => rows.map((c) => c.id)

it('导演列了出场名单就按名单带参考图，简称也不漏人；没列才按名字认', () => {
	const text = '桌面两端伸来昴与小鲁的手'
	expect(ids(depictedCharacters(cast, ['subaru', 'felt'], text))).toEqual([
		'subaru',
		'felt',
	])
	expect(ids(depictedCharacters(cast, [], text))).toEqual([])
	expect(ids(depictedCharacters(cast, undefined, text))).toEqual(['felt'])
	expect(ids(depictedCharacters(cast, undefined, '菲鲁特抬头'))).toEqual([
		'felt',
	])
})
