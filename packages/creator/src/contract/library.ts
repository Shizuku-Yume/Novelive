import {
	arr,
	bool,
	int,
	lit,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	type Schema,
	type Static,
	str,
} from '@earendil-works/pi-schema'
import { workSettingsSchema } from '@novelive/format/model'

// 书库与作品级设置分片：library.* 与 work.* 命令。
const empty = obj({})

export const libraryCommands = {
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
}

// 书库成员变化（绑定移除/重写、导入为工程注册新作品）：事件本身不携带
// 数据——书库的唯一事实来源是 library.list，事件只是「重读一次」的信号，
// 与 production.snapshot 触发共享书库 store 防抖刷新同一条机制。
export const libraryChangedEventSchema = obj({
	type: lit('library.changed'),
	payload: obj({ workId: opt(str({ minLength: 1 })) }),
})
export type LibraryChangedEvent = Static<typeof libraryChangedEventSchema>

export const libraryEventSchemas = {
	'library.changed': libraryChangedEventSchema,
} as const satisfies Record<string, Schema>
