import { scoped } from '../../i18n'

const t = scoped('kit')

export const CREW_ROLE_IDS = [
	'producer',
	'archivist',
	'writer',
	'reviewer',
	'director',
	'painter',
	'art_supervisor',
] as const

export type CrewRoleId = (typeof CREW_ROLE_IDS)[number]

export interface CrewRoleMeta {
	readonly id: CrewRoleId
	readonly label: string
}

export const CREW_ROLE_META: Record<CrewRoleId, CrewRoleMeta> = {
	producer: {
		id: 'producer',
		get label() {
			return t('制片')
		},
	},
	archivist: {
		id: 'archivist',
		get label() {
			return t('资料员')
		},
	},
	writer: {
		id: 'writer',
		get label() {
			return t('编剧')
		},
	},
	reviewer: {
		id: 'reviewer',
		get label() {
			return t('审稿')
		},
	},
	director: {
		id: 'director',
		get label() {
			return t('导演')
		},
	},
	painter: {
		id: 'painter',
		get label() {
			return t('画师')
		},
	},
	art_supervisor: {
		id: 'art_supervisor',
		get label() {
			return t('美术监修')
		},
	},
}
