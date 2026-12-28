import { crewRoleTitles } from '../../contract/refs'
import {
	type AnchorKind,
	CREW_ROLES,
	type CrewRole,
	type MessageFocus,
	type MessageFocusKind,
} from '../../domain/project'
import {
	ROLE_TOOL_NAMES,
	ROLE_WRITE_DOMAINS,
	type RoleWriteDomain,
} from './boundaries'
import {
	CREW_ROLE_MODEL_DEFAULTS,
	type CrewTextSlot,
	ROLE_MODEL_FALLBACK_CHAIN,
} from './model-resolver'
import { renderRolePrompt } from './prompts'

export interface RoleDefinition {
	id: CrewRole
	title: string
	badge: string
	anchors: readonly AnchorKind[]
	linkedToRole?: CrewRole
	canInitiateToCreator: boolean
	supportedFocusKinds: readonly MessageFocusKind[]
	toolNames: readonly string[]
	defaultModelSlot: CrewTextSlot
	modelFallbackChain: readonly CrewTextSlot[]
	supportsVariantSubSlot?: boolean
	requiresVision?: boolean
	writeDomains: readonly RoleWriteDomain[]
	syncToProducerOnWrite: boolean
	draftMode?: 'plain_text_nvs_with_finish_turn'
}

const ALL_FOCUS_KINDS: readonly MessageFocusKind[] = [
	'chapter',
	'scene',
	'sentence',
	'paragraph',
	'asset',
	'character',
	'location',
	'cg',
	'style',
	'glossary',
	'timeline',
	'relation',
	'foreshadowing',
	'rule',
	'custom',
]

const FOCUS_KIND_LABELS: Readonly<Record<MessageFocusKind, string>> = {
	chapter: '章节',
	scene: '场次',
	sentence: '台词/旁白句',
	paragraph: '原文段落',
	asset: '视觉素材',
	character: '角色设定',
	location: '地点设定',
	cg: 'CG 插画',
	style: '画风基准',
	glossary: '术语条目',
	timeline: '时间线事件',
	relation: '人物关系',
	foreshadowing: '伏笔条目',
	rule: '角色规则',
	custom: '自定义定位',
}

const ROLE_DEFINITIONS: Readonly<Record<CrewRole, RoleDefinition>> = {
	producer: {
		id: 'producer',
		title: crewRoleTitles.producer,
		badge: '制',
		anchors: ['work'],
		canInitiateToCreator: true,
		supportedFocusKinds: ALL_FOCUS_KINDS,
		toolNames: ROLE_TOOL_NAMES.producer,
		defaultModelSlot: CREW_ROLE_MODEL_DEFAULTS.producer,
		modelFallbackChain: ROLE_MODEL_FALLBACK_CHAIN.producer,
		writeDomains: ROLE_WRITE_DOMAINS.producer,
		syncToProducerOnWrite: false,
	},
	archivist: {
		id: 'archivist',
		title: crewRoleTitles.archivist,
		badge: '资',
		anchors: ['import', 'volume', 'bible', 'rule_topic'],
		canInitiateToCreator: false,
		supportedFocusKinds: [
			'paragraph',
			'chapter',
			'character',
			'location',
			'style',
			'glossary',
			'timeline',
			'relation',
			'foreshadowing',
			'rule',
			'custom',
		],
		toolNames: ROLE_TOOL_NAMES.archivist,
		defaultModelSlot: CREW_ROLE_MODEL_DEFAULTS.archivist,
		modelFallbackChain: ROLE_MODEL_FALLBACK_CHAIN.archivist,
		writeDomains: ROLE_WRITE_DOMAINS.archivist,
		syncToProducerOnWrite: true,
	},
	writer: {
		id: 'writer',
		title: crewRoleTitles.writer,
		badge: '编',
		anchors: ['chapter', 'rule_topic'],
		canInitiateToCreator: false,
		supportedFocusKinds: [
			'chapter',
			'scene',
			'sentence',
			'paragraph',
			'character',
			'glossary',
			'rule',
			'custom',
		],
		toolNames: ROLE_TOOL_NAMES.writer,
		defaultModelSlot: CREW_ROLE_MODEL_DEFAULTS.writer,
		modelFallbackChain: ROLE_MODEL_FALLBACK_CHAIN.writer,
		writeDomains: ROLE_WRITE_DOMAINS.writer,
		syncToProducerOnWrite: true,
		draftMode: 'plain_text_nvs_with_finish_turn',
	},
	reviewer: {
		id: 'reviewer',
		title: crewRoleTitles.reviewer,
		badge: '审',
		anchors: ['chapter', 'rule_topic'],
		canInitiateToCreator: false,
		supportedFocusKinds: [
			'chapter',
			'scene',
			'sentence',
			'paragraph',
			'character',
			'glossary',
			'timeline',
			'relation',
			'foreshadowing',
			'rule',
			'custom',
		],
		toolNames: ROLE_TOOL_NAMES.reviewer,
		defaultModelSlot: CREW_ROLE_MODEL_DEFAULTS.reviewer,
		modelFallbackChain: ROLE_MODEL_FALLBACK_CHAIN.reviewer,
		writeDomains: ROLE_WRITE_DOMAINS.reviewer,
		syncToProducerOnWrite: true,
	},
	director: {
		id: 'director',
		title: crewRoleTitles.director,
		badge: '导',
		anchors: ['chapter', 'rule_topic'],
		canInitiateToCreator: false,
		supportedFocusKinds: [
			'chapter',
			'scene',
			'sentence',
			'asset',
			'character',
			'location',
			'cg',
			'rule',
			'custom',
		],
		toolNames: ROLE_TOOL_NAMES.director,
		defaultModelSlot: CREW_ROLE_MODEL_DEFAULTS.director,
		modelFallbackChain: ROLE_MODEL_FALLBACK_CHAIN.director,
		writeDomains: ROLE_WRITE_DOMAINS.director,
		syncToProducerOnWrite: true,
	},
	painter: {
		id: 'painter',
		title: crewRoleTitles.painter,
		badge: '画',
		anchors: ['style', 'character', 'location', 'cg', 'chapter', 'rule_topic'],
		canInitiateToCreator: false,
		supportedFocusKinds: [
			'asset',
			'character',
			'location',
			'cg',
			'style',
			'chapter',
			'scene',
			'rule',
			'custom',
		],
		toolNames: ROLE_TOOL_NAMES.painter,
		defaultModelSlot: CREW_ROLE_MODEL_DEFAULTS.painter,
		modelFallbackChain: ROLE_MODEL_FALLBACK_CHAIN.painter,
		supportsVariantSubSlot: true,
		writeDomains: ROLE_WRITE_DOMAINS.painter,
		syncToProducerOnWrite: true,
	},
	art_supervisor: {
		id: 'art_supervisor',
		title: crewRoleTitles.art_supervisor,
		badge: '监',
		anchors: ['style', 'character', 'location', 'cg', 'chapter', 'rule_topic'],
		linkedToRole: 'painter',
		canInitiateToCreator: false,
		supportedFocusKinds: [
			'asset',
			'character',
			'location',
			'cg',
			'style',
			'chapter',
			'rule',
			'custom',
		],
		toolNames: ROLE_TOOL_NAMES.art_supervisor,
		defaultModelSlot: CREW_ROLE_MODEL_DEFAULTS.art_supervisor,
		modelFallbackChain: ROLE_MODEL_FALLBACK_CHAIN.art_supervisor,
		requiresVision: true,
		writeDomains: ROLE_WRITE_DOMAINS.art_supervisor,
		syncToProducerOnWrite: true,
	},
} as const

export const ALL_ROLE_DEFINITIONS: readonly RoleDefinition[] = CREW_ROLES.map(
	(role) => ROLE_DEFINITIONS[role],
)

export function getRoleDefinition(role: CrewRole): RoleDefinition {
	return ROLE_DEFINITIONS[role]
}

export function isAnchorAllowedForRole(
	role: CrewRole,
	anchorKind: AnchorKind,
): boolean {
	return ROLE_DEFINITIONS[role].anchors.includes(anchorKind)
}

export function formatMessageFocusContext(focus: MessageFocus): string {
	const kindLabel = FOCUS_KIND_LABELS[focus.kind] ?? focus.kind
	const targetLabel = focus.label ? `${focus.label}（${focus.id}）` : focus.id
	const details: string[] = [`类型：${kindLabel}`, `目标：${targetLabel}`]
	if (focus.chapterId) details.push(`章节：${focus.chapterId}`)
	if (focus.sceneId) details.push(`场次：${focus.sceneId}`)
	if (focus.sentenceId) details.push(`行锚点：#${focus.sentenceId}`)
	if (focus.assetId) details.push(`素材：${focus.assetId}`)
	if (focus.field) details.push(`字段：${focus.field}`)
	return `[定位焦点] ${details.join('｜')}`
}

export function buildRoleSystemPrompt(
	role: CrewRole,
	vars?: Record<string, string | undefined>,
): string {
	return renderRolePrompt(role, vars)
}
