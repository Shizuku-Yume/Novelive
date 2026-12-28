import { introducedName, type StoryWorld } from '@novelive/creator/contract'
import { scoped } from '../../i18n'
import { knownName, type Run } from './run'

const t = scoped('story')
type Roles = StoryWorld['roles']

/** 名牌、立绘、人物栏共用同一时点的称呼，不从素材编号反查姓名。 */
export function publicName(run: Run, roles: Roles, id: string) {
	if (id === run.role.characterId) return run.role.name
	const name = knownName(run.state, id)
	if (name) return name
	const index = roles.findIndex((role) => role.characterId === id)
	return index < 0 ? t('陌生人') : t('来客{{number}}', { number: index + 1 })
}

/** 原作和续写在读到本人自报姓名的这一句才换名牌。 */
export function disclosed(
	roles: Roles,
	run: Run,
	speaker: string | undefined,
	text: string,
) {
	if (!speaker || speaker === run.role.characterId) return
	const role = roles.find((c) => c.characterId === speaker)
	if (!role) return
	const name = introducedName(text, role.name, role.aliases)
	if (
		name &&
		(name === role.name || knownName(run.state, speaker) !== role.name)
	)
		return { [speaker]: name }
}
