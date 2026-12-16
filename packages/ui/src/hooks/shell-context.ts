import type {
	CommandOutput,
	ConfigUpdate,
	MaskedConfig,
} from '@novelive/creator/contract'
import type { LibraryStore } from '../features/library'

export interface SettingsHost {
	config: CommandOutput<'config.get'> | undefined
	updateConfig(patch: ConfigUpdate): Promise<MaskedConfig>
	resetConfig(): Promise<void>
	migrateLegacyProviders(): Promise<MaskedConfig>
}

export interface ShellOutletContext extends SettingsHost {
	agentOpen: boolean
	openAgent(sessionId?: string): void
	closeAgent(): void
	/** 共享书库（CON-1）：全应用唯一一份 library.list 数据，事件驱动保持实时。 */
	library: LibraryStore
	/** 兼容别名：改动书库后让共享 store 立即重读。 */
	refreshLibrary(): void
	/** 打开「作品设置与导出」抽屉（默认当前作品，也可指定作品 ID）。 */
	openWorkSettings(targetWorkId?: string): void
}
