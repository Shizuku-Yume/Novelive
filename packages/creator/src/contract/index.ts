/**
 * `@novelive/creator/contract` 公共出口：纯聚合 barrel。
 * 所有 schema / DTO / 命令表 / 事件表 / 帧与宿主接口的定义都住在
 * 各能力分片里；本文件只负责把它们汇总成对外的单一导出面——
 * 不得在此内联定义任何契约件。
 */

export * from './assets'
export * from './board'
export * from './commands'
export {
	chatRoleResolutions,
	formatInvalidConfigMessage,
	InvalidConfigError,
	type InvalidConfigProblem,
	type PreflightProblem,
	type PreflightProblemKind,
	type PreflightResult,
	type PreflightRole,
	type PreflightSlot,
	parseInvalidConfigMessage,
	preflightProblemKinds,
} from './config-preflight'
export {
	type ImportRegexError,
	type ImportRegexResult,
	validateReplacementRegex,
} from './config-replacements'
export {
	type ConfigError,
	type ConfigErrorReason,
	type ConfigUpdate,
	configErrorReasons,
	type MaskedConfig,
	type MaskedModelProvider,
	type ModelAssignments,
	type ModelProvider,
	type ModelRef,
	type ModelSlot,
	type ProductionRole,
	type ProductionSettings,
	type ProviderModel,
	type RoleModelBinding,
	roleModelDefaults,
	type TextSlot,
	type WriterReplacement,
	type WriterSettings,
} from './config-schema'
export * from './crew'
export * from './decisions'
export * from './direction'
export * from './drafts'
export * from './editor'
export * from './errors'
export * from './events'
export { imageEdges, imageProfile } from './image-profile'
export * from './import'
export * from './items'
export * from './library'
export * from './models'
export * from './novelive'
export * from './outline'
export {
	type DesktopProgressApi,
	installedProgressKey,
	legacySaveGroups,
	migrationProgress,
	playerProgressRequest,
	workProgress,
	workProgressSchema,
} from './player-progress'
export * from './production'
export { type ProjectErrorCode, projectErrorCodes } from './project'
export * from './publication'
export * from './queue'
export * from './refs'
export * from './routes'
export * from './screening'
export * from './sessions'
export * from './share'
export * from './side-story'
export * from './slow'
export * from './source'
export * from './source-commands'
export * from './story'
export * from './style-library'
export * from './transport'
export * from './usage'
export * from './workflow'
export { writerPreparationTools } from './writer'
