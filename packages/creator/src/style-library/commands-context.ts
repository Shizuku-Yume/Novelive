import type { ConfigStore } from '../config'
import type { EventEnvelope } from '../contract'
import type { StyleDto } from '../contract/style-library'
import type { RenderImage, TextConnection } from '../models'
import type { ReplayOptions } from '../replay'
import type { RunnerDeps } from './analysis/runner'
import type { StyleLibraryStore } from './store'
import type { StyleRecord, UsageRecorder } from './types'

/**
 * 画风库命令实现拆分的共享上下文：存储、事件发布、分析调度、
 * 试画并发登记与各命令组共用的助手，由 commands.ts 装配一次，
 * 按域分组的注册函数（references/trials）接收同一份。
 */

export type Publish = (envelope: EventEnvelope) => void

export type StyleLibraryDeps = {
	registerWorkCommands?: (ctx: StyleCommandContext) => void
	dataDir: string
	config: ConfigStore
	publish: Publish
	trashItems?: (paths: string[]) => Promise<void>
	strictReplayOptions(): ReplayOptions | undefined
}

export type ActiveTrials = Map<
	string,
	Set<{ controller: AbortController; done: Promise<void> }>
>

export type StyleCommandContext = {
	deps: StyleLibraryDeps
	store: StyleLibraryStore
	bindUsage: (styleId: string) => UsageRecorder
	analysisStarting: Map<string, number>
	deletingStyles: Map<string, number>
	activeTrials: ActiveTrials
	isDeleting: (styleId: string) => boolean
	incrementMap: (map: Map<string, number>, key: string) => void
	decrementMap: (map: Map<string, number>, key: string) => void
	toDto: (style: StyleRecord) => StyleDto
	publishChanged: (styleId: string) => void
	vision: () => Promise<TextConnection | undefined>
	render: (
		signal: AbortSignal,
		recordUsage: UsageRecorder,
		trial?: {
			styleId: string
			confirmResend?: boolean
			sample?: boolean
			delivered: (clear: () => Promise<void>, release: () => void) => void
		},
	) => Promise<RenderImage | undefined>
	runnerDeps: (styleId: string) => RunnerDeps
	updateAndPublish: (
		styleId: string,
		mutate: (style: StyleRecord) => void,
	) => Promise<StyleRecord>
}

export function notFound(message: string): never {
	throw { code: 'not_found', message }
}

export const styleMimeTypes: Record<string, string> = {
	'.png': 'image/png',
	'.jpg': 'image/jpeg',
	'.jpeg': 'image/jpeg',
	'.webp': 'image/webp',
}

export function imageExtension(fileName: string): string {
	const uploaded = fileName.includes('.')
		? fileName.slice(fileName.lastIndexOf('.')).toLowerCase()
		: ''
	return ['.png', '.jpg', '.jpeg', '.webp'].includes(uploaded)
		? uploaded
		: '.png'
}
