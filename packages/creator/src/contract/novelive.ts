import type { Command, CommandInput, CommandOutput } from './commands'
import type { DesktopProgressApi } from './player-progress'
import type { DesktopShareApi, Release } from './share'
import type {
	CloseAction,
	HostState,
	NoveliveEvents,
	WindowState,
} from './transport'

/**
 * 渲染端 `window.novelive` 的完整接口：命令调用（`call`/`on`）依赖
 * `./commands` 的命令类型，宿主能力面板依赖 `./transport` 与桌面分片的
 * 接口类型。独立成文件是因为命令装配（`./commands`）依赖传输分片
 * （`./transport`）的 `events.list` 命令，本接口若放回 transport 会构成
 * contract 内层循环。
 */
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
	attachmentUrl?(workId: string, path: string): string
	/**
	 * 把拖放事件的 File 对象解回文件系统路径（Electron webUtils；
	 * IMP-5 拖放导入的唯一正确途径——`File.path` 早已从 Electron 移除）。
	 * 浏览器开发宿主没有这条通道，返回空串，调用方按「拖入的不是本地文件」处理。
	 */
	filePathForFile?(file: File): string
	pickFolder(): Promise<string | null>
	pickFiles(kind: 'source' | 'txt' | 'image' | 'package'): Promise<string[]>
	pickMusic?(
		authorized: true,
	): Promise<{ path: string; contentId: string } | null>
	/** title 作为默认文件名。 */
	pickPackageDestination?(title: string): Promise<string | null>
	host: {
		/** 只截取当前窗口的可见舞台，不接触读档进度和缩略图。 */
		captureStage?(
			rect: Parameters<DesktopProgressApi['saveSlot']>[3],
		): Promise<string>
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
					playableCount: number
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
			outline(
				workId: string,
				version: number,
			): Promise<Release & { excerpt?: string }>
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
