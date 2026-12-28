import {
	unknown as anyValue,
	arr,
	bool,
	compile,
	int,
	lit,
	nullable,
	obj,
	oneOf,
	opt,
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { preflightIssueSchema } from './config-preflight'
import { commandErrorCodes } from './errors'
import { eventUnionSchema } from './events'

// 传输层分片：事件信封、命令错误、IPC 帧与宿主/窗口状态接口。
const generation = int({ minimum: 1 })
const scope = oneOf(['app', 'work'])
const requestId = int({ minimum: 1 })
const appSnapshot = obj({ ready: bool(), generation })
const envelope = obj({
	seq: int({ minimum: 1 }),
	scope,
	scopeId: str(),
	at: str(),
	event: eventUnionSchema,
})
export const commandErrorSchema = obj({
	// 命令错误的机器码：通用命令码之外，导入／工程错误码与状态门禁码
	// （invalid_state / visual_style_not_final / visual_busy）也能原样穿过
	// IPC 边界，UI 按码本地化或取门槛错误自带的可操作中文文案
	// （全部派生自导出列表，禁止重复字面量）。
	code: oneOf(commandErrorCodes),
	message: str(),
	preflight: opt(preflightIssueSchema),
	refusal: opt(
		obj({
			kind: oneOf(['model', 'parameter', 'request'] as const),
			words: opt(str()),
		}),
	),
})

export const eventsListCommand = {
	input: obj({ scope, scopeId: str(), afterSeq: int({ minimum: 0 }) }),
	output: obj({
		events: arr(envelope),
		gap: bool(),
		snapshot: nullable(appSnapshot),
	}),
}

export type CommandError = Static<typeof commandErrorSchema>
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
	obj({ type: lit('network'), generation, online: bool() }),
])

const creatorSchema = union([
	obj({ type: lit('result'), generation, requestId, result: anyValue() }),
	obj({ type: lit('error'), generation, requestId, error: commandErrorSchema }),
	obj({ type: lit('event'), generation, envelope }),
])

export const clientFrame = compile(clientSchema)
export const creatorFrame = compile(creatorSchema)
export const commandError = compile(commandErrorSchema)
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
	'creator.down': { generation: number; reason?: 'handshake' | 'hang' | 'exit' }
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
