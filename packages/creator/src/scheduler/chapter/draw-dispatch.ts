import type { SchedulerHost } from './host'
import type { TaskRow } from './types'

/**
 * Hot-reload-aware weighted image dispatch.
 *
 * Base assets draw `baseWeight` candidates concurrently inside one task
 * (spec §4.6), so a running base draw occupies that many generation slots
 * while variants occupy one — the accounting below keeps the total number
 * of concurrent generations within imageConcurrency. The weight is capped
 * at the concurrency itself: a degenerate concurrency-1 configuration
 * must not starve base tasks forever — they draw one candidate instead.
 * In-flight tasks keep the weight recorded when they started so a
 * hot-reload of imageConcurrency does not retroactively re-weight them.
 *
 * 角色级定稿放行（视觉设定工作台，contract.md Revision (s2) §2）：
 * 角色素材（立绘与表情差分，asset key 为 `<characterId>/…`）与记有
 * depicts 的 CG 等其用到的每个角色定稿才开工；角色没有工作台卡行
 * （工作台只覆盖准备阶段注册的卡）或素材与角色无关（地点、变体、
 * 不带人物记录的 CG）不受门禁。每次派发现读 visual_card：定稿/重开
 * 即时生效，不需要事件——重开一张卡，用到它的未开工图重新等待。
 *
 * `launch` is passed in by the dispatch loop to keep the module graph acyclic.
 */
export function dispatchImages(
	host: SchedulerHost,
	launch: (task: TaskRow, body: () => Promise<void>, weight?: number) => void,
	runImage: (
		task: TaskRow,
		basePlaceholder: boolean,
		candidateCount: number,
	) => Promise<void>,
) {
	// acquireSlot 推进队列后当前制作作品是 active；无槽位测试装置不走
	// acquireSlot，作品靠 start/confirmVisual 直接 requeue 进 queued。
	// 两种情况都按"队首作品"解析，只用于 running 配额统计与定稿门禁的
	// 卡行短路开关；候选查询自身已按 JOIN work 兜住作品状态，门禁按
	// 派发任务自身的作品现读（见下方 unfinalizedFor），不依赖这里的
	// 队首解析。
	const workId =
		host.slot?.workId ??
		host.get<{ work_id: string }>(
			`SELECT work_id FROM work WHERE status IN ('active', 'queued')
			ORDER BY queue_pos LIMIT 1`,
		)?.work_id ??
		null
	const baseWeight = Math.min(2, Math.max(1, host.imageConcurrency))
	const running = host.all<{ task_id: string; weight: number }>(
		`SELECT t.task_id,
			CASE WHEN a.base_key IS NULL THEN ${baseWeight} ELSE 1 END AS weight
		FROM task t
		JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id
		WHERE t.kind = 'image' AND t.status = 'running' AND (? IS NULL OR t.work_id = ?)`,
		workId,
		workId,
	)
	let slots =
		host.imageConcurrency -
		running.reduce(
			(sum, row) =>
				sum + (host.inflight.get(row.task_id)?.weight ?? row.weight),
			0,
		)
	// 定稿门禁按派发任务自身的作品现读 visual_card（同一工程并发作品
	// 各有自己的卡行；队首作品的卡不能替别的作品放行）。每次派发现有行，
	// 按作品记忆化——一次派发内同一作品的卡行不变，定稿/重开在下一次
	// 派发即时生效，不需要事件。卡行都不存在时（工作台未注册/纯写作路径）
	// 门禁不可能挡住任何图。
	const unfinalizedByWork = new Map<string, Set<string>>()
	const unfinalizedFor = (taskWorkId: string): Set<string> => {
		let set = unfinalizedByWork.get(taskWorkId)
		if (!set) {
			set = new Set(
				host
					.all<{ card_id: string }>(
						`SELECT card_id FROM visual_card
						WHERE work_id = ? AND kind = 'character' AND status != 'final'`,
						taskWorkId,
					)
					.map((row) => row.card_id),
			)
			unfinalizedByWork.set(taskWorkId, set)
		}
		return set
	}
	const blockedByCard = (
		taskWorkId: string,
		assetKey: string,
		depictsJson: string | null,
	) => {
		const unfinalized = unfinalizedFor(taskWorkId)
		if (unfinalized.size === 0) return false
		if (depictsJson) {
			let characters: unknown
			try {
				characters = (JSON.parse(depictsJson) as { characters?: unknown })
					.characters
			} catch {
				characters = undefined
			}
			if (
				Array.isArray(characters) &&
				characters.some(
					// depicts.characters 记的是造型级 id（director：
					// `<characterId>/<costumeId>`），角色卡按角色 id 定稿——
					// 命中首段即等这个角色。
					(id): id is string => {
						if (typeof id !== 'string') return false
						const slash = id.indexOf('/')
						return unfinalized.has(slash < 0 ? id : id.slice(0, slash))
					},
				)
			)
				return true
		}
		// 角色素材键是 `<characterId>/<costumeId>[/...]`：首段命中未定稿卡
		// 即等待；地点/变体/CG 的首段永远不会是角色卡 id（卡 id 是设定集
		// 角色 id，素材键只有角色素材以角色 id 开头）。没有 '/' 的键
		// 整段即首段（indexOf 为 -1 时 slice 会给空串，永远匹配不上——
		// 那会把门禁漏掉，必须取整键）。
		const slash = assetKey.indexOf('/')
		return unfinalized.has(slash < 0 ? assetKey : assetKey.slice(0, slash))
	}
	const queued = host.all<
		TaskRow & {
			base_status: string | null
			weight: number
			depicts: string | null
		}
	>(
		`SELECT t.*, b.status AS base_status,
			CASE WHEN a.base_key IS NULL THEN ${baseWeight} ELSE 1 END AS weight,
			a.depicts AS depicts
		FROM task t
		JOIN work w ON w.work_id = t.work_id
		JOIN asset a ON a.work_id = t.work_id AND a.asset_key = t.ref_id
		LEFT JOIN asset b ON b.work_id = a.work_id AND b.asset_key = a.base_key
		WHERE t.kind = 'image' AND t.status = 'queued' AND w.status IN ('active', 'awaiting_confirm')
			AND (? IS NULL OR (t.work_id = ? AND w.status = 'active'))
			AND (a.base_key IS NULL OR b.status IN ('drawn', 'stale', 'placeholder'))
		ORDER BY t.priority DESC, t.seq`,
		workId,
		workId,
	)
	// 门禁只是排队谓词，不占权重：被拦的图跳过分发，槽位让给后面
	// 不被拦的图（其余角色照常开工——「定稿后用到它的图才开工」
	// 是按角色的，不是整批暂停）。
	const dispatchable = queued.filter(
		(task) => !blockedByCard(task.work_id, task.ref_id, task.depicts),
	)
	for (const task of dispatchable) {
		if (slots < task.weight) break
		slots -= task.weight
		launch(
			task,
			() => runImage(task, task.base_status === 'placeholder', task.weight),
			task.weight,
		)
	}
}
