import {
	unknown as anyValue,
	arr,
	bool,
	compile,
	int,
	lit,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { workSettingsSchema } from '@novelive/format/model'
import { preflightResultSchema } from '../config/preflight'
import {
	configErrorSchema,
	configUpdateSchema,
	maskedConfigSchema,
	textCatalogSchema,
} from '../config/schema'
import { usageCommands } from '../usage/contract'
import { agentTraceCommands } from './agent-trace'
import { chatCommands } from './chat'
import { editorCommands } from './editor'
import { importErrorCodes, stateErrorCodes } from './errors'
import {
	actionProgressEventSchema,
	bibleChangedEventSchema,
	chapterChangedEventSchema,
	chatJobEventSchema,
	chatMessageEventSchema,
	configChangedEventSchema,
	importProgressEventSchema,
	libraryChangedEventSchema,
	usageRecordedEventSchema,
} from './events'
import { importCommands } from './import'
import type { DesktopProgressApi } from './player-progress'
import {
	productionChapterRecordEventSchema,
	productionCommands,
	productionQueueEventSchema,
	productionSnapshotEventSchema,
} from './production'
import { projectErrorCodes } from './project'
import type { DesktopShareApi } from './share'
import {
	styleLibraryChangedEventSchema,
	styleLibraryCommands,
	styleLibraryProgressEventSchema,
} from './style-library'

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
} from '../config/preflight'
export {
	type ImportRegexError,
	type ImportRegexResult,
	parseImportedRegexRules,
	validateReplacementRegex,
} from '../config/replacements'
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
	type WriterPreset,
	type WriterReplacement,
	type WriterSettings,
} from '../config/schema'
export {
	type UnreadableProjectReason,
	unreadableProjectReasons,
} from '../usage/contract'
export * from './agent-trace'
export * from './chat'
export * from './editor'
export * from './errors'
export * from './events'
export * from './import'
export { installedProgressKey } from './player-progress'
export * from './production'
export { type ProjectErrorCode, projectErrorCodes } from './project'
export * from './queue'
export * from './share'
export * from './slow'
export * from './style-library'

const generation = int({ minimum: 1 })
const scope = oneOf(['app', 'work'])
const requestId = int({ minimum: 1 })
const empty = obj({})
const appSnapshot = obj({ ready: bool(), generation })
const envelope = obj({
	seq: int({ minimum: 1 }),
	scope,
	scopeId: str(),
	at: str(),
	event: union([
		chatMessageEventSchema,
		chatJobEventSchema,
		productionSnapshotEventSchema,
		productionQueueEventSchema,
		productionChapterRecordEventSchema,
		chapterChangedEventSchema,
		actionProgressEventSchema,
		bibleChangedEventSchema,
		importProgressEventSchema,
		libraryChangedEventSchema,
		configChangedEventSchema,
		usageRecordedEventSchema,
		// 画风库两个事件（common.md 禁止编辑 contract/events.ts，所以它们
		// 不进 events.ts 的 eventSchemas/validators；传输信封在这里并入，
		// 发布侧校验由 runtime.ts 的注册行补充——见 styleLibraryEventValidators）。
		styleLibraryChangedEventSchema,
		styleLibraryProgressEventSchema,
	]),
})
const error = obj({
	// 命令错误的机器码：通用命令码之外，导入／工程错误码与状态门禁码
	// （invalid_state / visual_style_not_final / visual_busy）也能原样穿过
	// IPC 边界，UI 按码本地化或取门槛错误自带的可操作中文文案
	// （全部派生自导出列表，禁止重复字面量）。
	code: oneOf([
		'auth',
		'not_found',
		'unsupported',
		'network',
		'moderation',
		'invalid_config',
		'vision_unsupported',
		'context_limit',
		'reasoning_limit',
		'stale_revision',
		'unpublished',
		'cancelled',
		'validation',
		'creator_down',
		'creator_slow',
		'internal',
		...importErrorCodes,
		...projectErrorCodes,
		...stateErrorCodes,
	]),
	message: str(),
})
const imageCapability = union([
	obj({ ok: lit(true), path: str(), thumbnail: str() }),
	obj({ ok: lit(false), error }),
])

export const commands = {
	...agentTraceCommands,
	...usageCommands,
	...chatCommands,
	...editorCommands,
	...productionCommands,
	...importCommands,
	...styleLibraryCommands,
	'library.list': {
		input: empty,
		output: obj({
			works: arr(
				obj({
					workId: str(),
					title: str(),
					published: int(),
					chapters: int(),
					project: opt(
						obj({
							directory: str(),
							seriesId: str(),
							seriesTitle: str(),
							volumeId: str(),
							volumeTitle: str(),
							volumeIndex: int({ minimum: 1 }),
						}),
					),
					reviewPending: bool(),
					imported: bool(),
					lastActivityAt: num(),
					mainVisual: opt(
						obj({
							// 缓存相对路径（`production/<sha256>.webp`），界面经
							// `window.novelive.resourceUrl(mainVisual.src)` 转为 `novelive://cache/...`。
							src: str({ minLength: 1 }),
							version: num(),
						}),
					),
				}),
			),
			// 读不了的绑定逐条列出（LIB-1/NAV-2）：workId、最后已知的目录、
			// 机器原因；UI 按 reason 本地化并给出 重新定位／移除。
			unreadable: arr(
				obj({
					workId: str(),
					// 绑定时刻记住的作品名：行标题用它而不是裸 UUID；老绑定没有。
					title: opt(str()),
					directory: nullable(str()),
					reason: oneOf([
						'missing-directory',
						'not-a-project',
						'work-not-found',
						'unreadable',
					]),
					message: str(),
				}),
			),
		}),
	},
	'library.remove': {
		input: obj({ workId: str({ minLength: 1 }), trash: opt(bool()) }),
		// 忘掉绑定；trash 时工程文件夹已挪进系统回收站。回收站失败不吞：
		// 绑定已忘掉（移除本身成功），trashError 带上原因让 UI 说清。
		output: obj({
			removed: lit(true),
			trashed: bool(),
			trashError: opt(str()),
		}),
	},
	'library.relocate': {
		input: obj({
			workId: str({ minLength: 1 }),
			directory: str({ minLength: 1 }),
		}),
		output: obj({ workId: str(), directory: str() }),
	},
	'work.getSettings': {
		// 作品级设置读取（不需章节行——视觉待定稿期间章节文件尚未提交，
		// 借道 editor.snapshot 的读取必抛；「自动定稿」开关恰恰在那个
		// 阶段最需要可用）。revision 与 editor.snapshot 的 settingsRevision
		// 同一内容哈希，可直接喂 work.saveSettings。
		input: obj({ workId: str({ minLength: 1 }) }),
		output: obj({
			revision: str({ minLength: 1 }),
			settings: workSettingsSchema,
		}),
	},
	'work.saveSettings': {
		// PRD-7：整份作品设置的乐观修订写回；revision 即 editor.snapshot
		// 返回的 settingsRevision，陈旧时抛 stale_revision。
		input: obj({
			workId: str({ minLength: 1 }),
			revision: str({ minLength: 1 }),
			settings: workSettingsSchema,
		}),
		output: obj({
			revision: str({ minLength: 1 }),
			settings: workSettingsSchema,
		}),
	},
	'work.restoreDerivedAccent': {
		// 从当前主视觉重新提取默认主色，写入 settings.accent 并标记
		// accentSource: 'main-visual'；返回最新修订号与整份设置。
		// 尚未生成主视觉时抛 invalid_state。
		input: obj({ workId: str({ minLength: 1 }) }),
		output: obj({
			revision: str({ minLength: 1 }),
			settings: workSettingsSchema,
		}),
	},
	'config.get': {
		input: empty,
		output: union([maskedConfigSchema, configErrorSchema]),
	},
	'config.update': { input: configUpdateSchema, output: maskedConfigSchema },
	'config.reset': { input: empty, output: maskedConfigSchema },
	'config.migrateLegacyProviders': { input: empty, output: maskedConfigSchema },
	'config.preflight': { input: empty, output: preflightResultSchema },
	'config.revealProviderKey': {
		input: obj({ providerId: str({ minLength: 1 }) }),
		output: obj({ apiKey: str() }),
	},
	'model.suggestCatalogCapabilities': {
		input: textCatalogSchema,
		output: nullable(
			obj({
				contextWindow: nullable(int({ minimum: 4096 })),
				vision: nullable(lit(true)),
			}),
		),
	},
	'model.fetchProviderModels': {
		input: obj({ providerId: str({ minLength: 1 }) }),
		output: obj({
			models: arr(obj({ id: str(), label: opt(str()) })),
		}),
	},
	'model.enrichModels': {
		input: obj({
			providerId: str({ minLength: 1 }),
			models: arr(
				obj({ id: str({ minLength: 1 }), name: str({ minLength: 1 }) }),
			),
		}),
		output: obj({
			results: arr(
				obj({
					id: str(),
					matched: bool(),
					matchedId: opt(str()),
					sources: opt(arr(oneOf(['models.dev', 'openrouter', 'builtin']))),
					contextWindow: opt(int({ minimum: 4096 })),
					maxOutputTokens: opt(int({ minimum: 1 })),
					vision: opt(bool()),
				}),
			),
			failedSources: opt(
				arr(
					obj({
						source: oneOf(['models.dev', 'openrouter']),
						message: str(),
					}),
				),
			),
		}),
	},
	'model.testText': {
		input: obj({
			slot: opt(oneOf(['fast', 'main', 'writing', 'visual'])),
			providerId: opt(str({ minLength: 1 })),
			modelId: opt(str({ minLength: 1 })),
			vision: opt(bool()),
			probeCapabilities: opt(bool()),
		}),
		output: obj({
			ok: lit(true),
			capabilities: opt(
				obj({
					forced_tool: opt(obj({ supported: bool(), detail: opt(str()) })),
					strict_schema: opt(obj({ supported: bool(), detail: opt(str()) })),
					vision: opt(obj({ supported: bool(), detail: opt(str()) })),
					cancel: opt(obj({ supported: bool(), detail: opt(str()) })),
				}),
			),
		}),
	},
	'model.testImage': {
		input: obj({
			providerId: opt(str({ minLength: 1 })),
			modelId: opt(str({ minLength: 1 })),
		}),
		output: obj({
			generate: imageCapability,
			transparent: imageCapability,
			edit: imageCapability,
		}),
	},
	'events.list': {
		input: obj({ scope, scopeId: str(), afterSeq: int({ minimum: 0 }) }),
		output: obj({
			events: arr(envelope),
			gap: bool(),
			snapshot: nullable(appSnapshot),
		}),
	},
	'debug.sqliteSmoke': {
		input: empty,
		output: obj({ ok: bool(), journalMode: lit('wal'), value: int() }),
	},
	'debug.sharpSmoke': { input: empty, output: obj({ ok: bool() }) },
	// Test/eval harnesses install the explicit run budget production would
	// otherwise never have; production code itself reads no budget env vars.
	'debug.setRunBudget': {
		input: obj({
			budget: nullable(
				obj({
					tokens: int({ minimum: 0 }),
					images: int({ minimum: 0 }),
					softFraction: opt(num({ minimum: 0, maximum: 1 })),
					runId: opt(str()),
				}),
			),
		}),
		output: obj({ ok: bool() }),
	},
}

export type Command = keyof typeof commands
export type CommandInput<K extends Command> = Static<
	(typeof commands)[K]['input']
>
export type CommandOutput<K extends Command> = Static<
	(typeof commands)[K]['output']
>
export type CommandError = Static<typeof error>
export type EventEnvelope = Static<typeof envelope>

const clientSchema = union([
	obj({
		type: lit('call'),
		generation,
		requestId,
		command: str(),
		payload: anyValue(),
	}),
	obj({ type: lit('cancel'), generation, requestId }),
])

const creatorSchema = union([
	obj({ type: lit('result'), generation, requestId, result: anyValue() }),
	obj({ type: lit('error'), generation, requestId, error }),
	obj({ type: lit('event'), generation, envelope }),
])

export const clientFrame = compile(clientSchema)
export const creatorFrame = compile(creatorSchema)
export const commandError = compile(error)
export function creatorCommandError(error: unknown): CommandError {
	const failure =
		error instanceof Error && 'code' in error
			? { code: error.code, message: error.message }
			: error
	if (commandError.check(failure)) return failure
	// The wire shape has no detail slot, so the original message rides the
	// message field after the localized prefix: the panel humanizes the
	// machine-readable code and shows the remainder in the details
	// disclosure, which is how filesystem failures keep naming their cause
	// instead of collapsing into a model-error sentence. Stack traces never
	// cross — Error.message carries no stack.
	const detail =
		error instanceof Error && error.message ? error.message : undefined
	return {
		code: 'internal',
		message: detail ? `创作端命令失败：${detail}` : '创作端命令失败',
	}
}
export type ClientFrame = Static<typeof clientSchema>
export type CreatorFrame = Static<typeof creatorSchema>

export interface HostState {
	creator: 'starting' | 'ready' | 'down' | 'failed'
	generation: number
	breakerOpen: boolean
	logDir: string
	homeDir: string
}

export interface WindowState {
	maximized: boolean
	fullscreen: boolean
}

export type CloseAction = 'ask' | 'tray' | 'quit'

export interface NoveliveEvents {
	'creator.ready': { generation: number }
	'creator.down': { generation: number }
	/**
	 * 创作端进程活着但对心跳/读取没有响应（卡住未死）：主进程看门狗
	 * 或快读命令的软超时都可能触发；界面据此给出重启入口。
	 */
	'creator.slow': { generation: number }
	event: EventEnvelope
	'package.open': undefined
	/**
	 * 宿主请求界面转去某个位置（系统通知点击、作品包打开）。导航与否
	 * 由界面决定——正在播放/编辑时先给可点击的提示，绝不硬改写 hash
	 * 把用户从当前页面拽走。
	 */
	'shell.navigate': { path: string }
	/** 点击关闭窗口且偏好为「每次询问」时，通知界面弹出关闭确认框。 */
	'window.closePrompt': undefined
	/** 关闭窗口偏好变更时同步给设置页。 */
	'window.closeActionChanged': CloseAction
}
export interface Novelive {
	call<K extends Command>(
		command: K,
		payload: CommandInput<K>,
	): {
		promise: Promise<CommandOutput<K>>
		cancel(): void
	}
	on<K extends keyof NoveliveEvents>(
		event: K,
		handler: (payload: NoveliveEvents[K]) => void,
	): () => void
	resourceUrl(path: string): string
	/**
	 * 把拖放事件的 File 对象解回文件系统路径（Electron webUtils；
	 * IMP-5 拖放导入的唯一正确途径——`File.path` 早已从 Electron 移除）。
	 * 浏览器开发宿主没有这条通道，返回空串，调用方按「拖入的不是本地文件」处理。
	 */
	filePathForFile?(file: File): string
	pickFolder(): Promise<string | null>
	pickFiles(kind: 'source' | 'txt' | 'image' | 'package'): Promise<string[]>
	pickPackageDestination?(): Promise<string | null>
	host: {
		progress?: DesktopProgressApi
		share?: DesktopShareApi
		installed?: {
			list(): Promise<
				{
					workId: string
					title: string
					version: number
					chapters: number
					published: number
					/**
					 * 包内主视觉（`assets/style/main-visual.webp` 随包安装时存在）：
					 * 与书库封面同一形状——`src` 为缓存相对路径，界面经
					 * `window.novelive.resourceUrl(mainVisual.src)` 加版本 query
					 * 取图；包里没有主视觉时字段缺席，界面回退渐变封面。
					 */
					mainVisual?: {
						src: string
						version: number
					}
				}[]
			>
			chapter(
				workId: string,
				version: number,
				chapterId?: string,
			): Promise<CommandOutput<'production.playerChapter'>>
			/** 卸载已导入的作品：安装目录删除、归档包挪进回收站；存档与已读保留。 */
			remove(
				workId: string,
				version: number,
			): Promise<{ uninstalled: true; archived: boolean }>
			takeOpenFile(): Promise<string | null>
			/**
			 * Non-consuming check for pending double-clicked package files.
			 * The shell polls this on mount so a `package.open` event that
			 * arrived before the renderer subscribed is never stranded;
			 * `takeOpenFile` remains the only consuming path.
			 */
			hasOpenFile(): Promise<boolean>
		}
		about?: {
			info(): Promise<{ version: string; packaged: boolean }>
			open(kind: 'license' | 'notices' | 'source'): Promise<void>
			checkUpdates(): Promise<void>
		}
		/** Window controls for the renderer-drawn title bar (desktop only). */
		window?: {
			platform: 'darwin' | 'win32' | 'linux'
			state(): Promise<WindowState>
			onState(handler: (state: WindowState) => void): () => void
			minimize(): void
			toggleMaximize(): void
			close(): void
		}
		/** Records that the first-run guide was seen, so launches skip it. */
		onboarding?: {
			done(): Promise<void>
		}
		/** Window close behavior: ask every time, minimize to tray, or quit directly. */
		closeAction?: {
			get(): Promise<CloseAction>
			set(action: CloseAction): Promise<void>
			respond(
				choice: 'tray' | 'quit' | 'cancel',
				remember: boolean,
			): Promise<void>
		}
		appState(): Promise<HostState>
		revealPath?(target: { root: string; path: string }): Promise<void>
		openLogDir(): Promise<void>
		restartCreator(): Promise<void>
	}
}
