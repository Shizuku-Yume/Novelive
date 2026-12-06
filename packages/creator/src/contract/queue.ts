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
	type Static,
	str,
	union,
} from '@earendil-works/pi-schema'
import { chapterStepSchema } from '@novelive/format/model'
import { workVolumeLinkSchema } from './import'

const text = str({ minLength: 1 })
const count = int({ minimum: 0 })
const queueWork = {
	link: workVolumeLinkSchema,
	projectDir: text,
	title: text,
}

// Only queued works are ordered and can be moved. Confirming re-enters at the
// head of queued, without replacing active; restoring after a crash pauses it.
export const productionQueueSchema = obj({
	active: nullable(obj({ ...queueWork, status: lit('active') })),
	queued: arr(obj({ ...queueWork, status: lit('queued') })),
	inactive: arr(
		union([
			obj({
				...queueWork,
				status: lit('awaiting_confirm'),
				// confirm_visual is dead (task06 contract revision fx-ui §2):
				// chapter rows commit and instantly resume the moment the visual
				// gate opens, so the work never rests at it — confirm_first is
				// the only confirm point a queue row can honestly carry.
				reason: lit('confirm_first'),
			}),
			obj({
				...queueWork,
				status: lit('paused'),
				reason: oneOf([
					'chapter_failed',
					'image_unsupported',
					'budget_paused',
					'stopped',
					'crashed',
				]),
				// 等待视觉定稿（fx-ui §2）：视觉工作台存在且第一章放行门未开——
				// 纯持久行投影，缺省即 false。暂停的作品在等待定稿时同样亮
				// 「视觉设定等你定稿」，优先级高于暂停状态词。
				visualPending: opt(bool()),
			}),
			// A work whose preparation (previews/synthesis/screening/candidates)
			// is burning model calls or waits for the creator; it holds no
			// production slot yet, hence inactive — but it must be visible.
			// `done` is the visual-workbench parking truth: preparation finished
			// but the creator has not finalized the visual cards, so no chapter
			// rows exist and the work never entered the production slot — the
			// queue must still show it honestly rather than vanish it.
			obj({
				...queueWork,
				status: lit('preparing'),
				preparation: obj({
					status: oneOf(['running', 'stopped', 'failed', 'blocked', 'done']),
					// The running stage as structured data — never a pre-built
					// string: the UI formats it in the active locale.
					activeStage: opt(
						obj({
							id: oneOf(['preview', 'synthesis', 'screening', 'candidates']),
							done: count,
							total: count,
						}),
					),
					done: count,
					total: count,
				}),
				// 等待视觉定稿（fx-ui §2）：与 paused 行同一投影——视觉活动已
				// 发生（卡/候选行或准备已跑完）但第一章放行门未开。准备还在跑
				// 视觉候选时同样可以亮。
				visualPending: opt(bool()),
			}),
			obj({ ...queueWork, status: lit('done') }),
			// A bound project that could not be opened or recovered at startup:
			// no series/volume/work identity can be honestly resolved without
			// opening the project, so instead of a link the entry carries the
			// binding file name (the file under projects/ that pointed at the
			// project). The failure reason is the raw error message, surfaced as
			// the details disclosure alongside the localized unavailable label.
			obj({
				bindingKey: text,
				projectDir: opt(text),
				title: text,
				status: lit('unavailable'),
				reason: lit('unreadable'),
				detail: text,
			}),
		]),
	),
})
export type ProductionQueue = Static<typeof productionQueueSchema>

const usageFields = {
	link: workVolumeLinkSchema,
	// Epoch milliseconds of an actual call, not a forecast.
	at: count,
	phase: union([
		oneOf(['import', 'preview', 'synthesize', 'chat']),
		chapterStepSchema,
	]),
	model: text,
	// null is unpriced; zero is a known price.
	costUsd: nullable(num({ minimum: 0 })),
	// 供应商显示名（模型来自供应商绑定时）与连接的人话标签
	// （「供应商 / 模型」或旧槽位的 host）；旧行没有这两列，字段缺省。
	provider: opt(str()),
	connection: opt(str()),
}

export const productionUsageSchema = union([
	obj({
		...usageFields,
		kind: lit('text'),
		inputTokens: count,
		outputTokens: count,
		cacheReadTokens: count,
		cacheWriteTokens: count,
	}),
	obj({ ...usageFields, kind: lit('image'), imageCount: count }),
])
export type ProductionUsage = Static<typeof productionUsageSchema>
