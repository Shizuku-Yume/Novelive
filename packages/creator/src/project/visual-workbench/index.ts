import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { projectFiles } from '@novelive/format/model'
import type { StateErrorCode } from '../../contract/errors'
import type { PermanentFailureReason } from '../../contract/production'
import { isFsError } from '../../fs-error'
import type { Project } from '../index'

/**
 * 视觉设定工作台的状态与版本存储（规格「视觉设定工作台」「How it is built ·
 * 工作台状态」；契约见 .workflow/evidence/visual-direction/task06/contract.md）。
 *
 * 每张卡（画风卡 + 每个角色卡）有草稿/定稿两种状态；候选按「版本」组织——
 * 一次画出的一批候选是一个版本，「在这张基础上改」以某张旧候选为参考画出
 * 新的一批，历史全部保留；恢复旧版只移动生效指针、覆盖安装文件，不删历史。
 *
 * 本模块只做持久读写与状态校验：出图、安装、调度放行都由调用方
 * （session.ts 命令处理器 / prepareVisual）完成。所有函数同步读 SQLite——
 * 与 production 会话的 emit/快照同处于串行的 runJob 里，不需要异步。
 */

/** 工作台卡的持久行。 */
export type WorkbenchCard = {
	cardId: string
	kind: 'style' | 'character'
	status: 'draft' | 'final'
	/** 第一章主要角色（major && firstSeenChapter ∈ 第一章）；画风卡恒为 false。 */
	firstChapter: boolean
	finalizedAt?: number
}

/** 候选来源：首批自动生成 / 在这张基础上改 / EPUB 插图裁入 / 上传 / 向导参考图。 */
export type CandidateSource =
	| 'batch'
	| 'redraw'
	| 'epub'
	| 'upload'
	| 'reference'

export type CandidateEntry = {
	candidateIndex: number
	cachePath: string
	source: CandidateSource
}

export type CandidateVersion = {
	version: number
	createdAt: number
	note?: string
	base?: { version: number; candidateIndex: number }
	candidates: CandidateEntry[]
}

export type WorkbenchNote = {
	noteId: string
	cardId: string
	costumeId: string
	note: string
	createdAt: number
}

/** 一组（卡 + 造型）的版本历史与生效指针，快照组装直接用。 */
export type CandidateGroup = {
	cardId: string
	costumeId: string
	versions: CandidateVersion[]
	current?: { version: number; candidateIndex: number }
}

/** readWorkbenchState 的一次性读出结果。 */
export type WorkbenchState = {
	cards: WorkbenchCard[]
	groups: CandidateGroup[]
	notes: WorkbenchNote[]
	gates: { styleFinal: boolean; firstChapterReady: boolean }
}

/** 造型组永久性失败的持久标记：重开后重建快照与阻止自动重试。 */
export type GroupPermanentFailure = {
	cardId: string
	costumeId: string
	reason: PermanentFailureReason
	message: string
	failedCount: number
	modelKey: string
	updatedAt: number
}

/** 命令校验失败的抛出形状——与 production/fail 的 {code, message} 一致，
 * session 层捕获后走 creatorCommandError 跨过 IPC。必须是 function 声明：
 * TS 只对函数声明（不是 const 箭头）做 never 返回的调用后收窄。 */
export function workbenchFail(
	// invalid_config 是通用命令码；两个视觉门禁码在册于
	// contract/errors 的 stateErrorCodes——wire schema 从同一份列表派生，
	// 门槛错误的中文指引因此能原样穿过 IPC（不被抹成 internal）。
	code:
		| 'invalid_config'
		| Extract<StateErrorCode, 'visual_style_not_final' | 'visual_busy'>,
	message: string,
): never {
	throw { code, message }
}

type CardRow = {
	card_id: string
	kind: 'style' | 'character'
	status: 'draft' | 'final'
	first_chapter: number
	finalized_at: number | null
}

type CandidateRow = {
	card_id: string
	costume_id: string
	version: number
	candidate_index: number
	cache_path: string
	source: CandidateSource
	note: string | null
	base_version: number | null
	base_candidate_index: number | null
	created_at: number
}

function readCards(project: Project, workId: string): WorkbenchCard[] {
	const rows = project.database
		.prepare(
			`SELECT card_id, kind, status, first_chapter, finalized_at
			FROM visual_card WHERE work_id = ? ORDER BY rowid`,
		)
		.all(workId) as CardRow[]
	return rows.map((row) => ({
		cardId: row.card_id,
		kind: row.kind,
		status: row.status,
		firstChapter: row.first_chapter === 1,
		...(row.finalized_at !== null ? { finalizedAt: row.finalized_at } : {}),
	}))
}

function readGroups(project: Project, workId: string): CandidateGroup[] {
	const rows = project.database
		.prepare(
			`SELECT card_id, costume_id, version, candidate_index, cache_path, source,
				note, base_version, base_candidate_index, created_at
			FROM visual_candidate WHERE work_id = ?
			ORDER BY card_id, costume_id, version, candidate_index`,
		)
		.all(workId) as CandidateRow[]
	const currents = new Map(
		(
			project.database
				.prepare(
					`SELECT card_id, costume_id, version, candidate_index
					FROM visual_current WHERE work_id = ?`,
				)
				.all(workId) as {
				card_id: string
				costume_id: string
				version: number
				candidate_index: number
			}[]
		).map((row) => [
			`${row.card_id}/${row.costume_id}`,
			{ version: row.version, candidateIndex: row.candidate_index },
		]),
	)
	const groups = new Map<string, CandidateGroup>()
	const versions = new Map<string, CandidateVersion>()
	for (const row of rows) {
		const groupKey = `${row.card_id}/${row.costume_id}`
		let group = groups.get(groupKey)
		if (!group) {
			group = {
				cardId: row.card_id,
				costumeId: row.costume_id,
				versions: [],
			}
			groups.set(groupKey, group)
		}
		const versionKey = `${groupKey}/${row.version}`
		let version = versions.get(versionKey)
		if (!version) {
			version = {
				version: row.version,
				createdAt: row.created_at,
				...(row.note !== null ? { note: row.note } : {}),
				...(row.base_version !== null && row.base_candidate_index !== null
					? {
							base: {
								version: row.base_version,
								candidateIndex: row.base_candidate_index,
							},
						}
					: {}),
				candidates: [],
			}
			versions.set(versionKey, version)
			group.versions.push(version)
		}
		version.candidates.push({
			candidateIndex: row.candidate_index,
			cachePath: row.cache_path,
			source: row.source,
		})
	}
	for (const [key, current] of currents) {
		const group = groups.get(key)
		if (group) group.current = current
	}
	return [...groups.values()]
}

function readNotes(project: Project, workId: string): WorkbenchNote[] {
	const rows = project.database
		.prepare(
			`SELECT note_id, card_id, costume_id, note, created_at
			FROM visual_note WHERE work_id = ? ORDER BY created_at`,
		)
		.all(workId) as {
		note_id: string
		card_id: string
		costume_id: string
		note: string
		created_at: number
	}[]
	return rows.map((row) => ({
		noteId: row.note_id,
		cardId: row.card_id,
		costumeId: row.costume_id,
		note: row.note,
		createdAt: row.created_at,
	}))
}

// ---- 状态读取（s2-scheduling 的放行判定每次重读这些，无缓存状态遗漏）----

// 闸门判定的 (db, projectRoot) 变体：Project 方法只是转发，生产队列投影
// （readQueueWork 只有 DatabaseSync 与工程根，不开 Project）共用同一份
// 判定——两份实现会随门禁语义漂移而说谎，必须单源。
export function cardFinalRow(
	db: DatabaseSync,
	workId: string,
	cardId: string,
): boolean {
	return (
		db
			.prepare(
				"SELECT 1 FROM visual_card WHERE work_id = ? AND card_id = ? AND status = 'final'",
			)
			.get(workId, cardId) !== undefined
	)
}

export function isCardFinal(
	project: Project,
	workId: string,
	cardId: string,
): boolean {
	return cardFinalRow(project.database, workId, cardId)
}

export function styleFinalGate(
	db: DatabaseSync,
	projectRoot: string,
	workId: string,
): boolean {
	if (cardFinalRow(db, workId, 'style')) return true
	// 继承画风的续卷不注册自己的画风卡行（系列级事实不是工作台行——
	// 界面不为同一条目开一张空洞回声卡），但「画风已定稿」的闸门事实
	// 对它照样成立：系列级存在 confirmed 条目即定稿，与 productionBible
	// 的分层读（作品级 → 系列级 fallthrough）同一份判定。无卡行的作品
	// 所在系列也没有确认画风时照旧未定稿（工作台未注册/纯写作路径的
	// 退化语义不变）。
	// project.read 是 async，门禁判定（派发循环/afterCardFinalized）走同步
	// SQLite——系列级画风文件直接同步读，与 session 的 registry 探测同一
	// 模式；文件不存在（从没定稿过画风的系列）即未确认。
	const path = join(projectRoot, projectFiles.style({ level: 'series' }).path)
	let entries: { status?: string }[]
	try {
		entries =
			(
				JSON.parse(readFileSync(path, 'utf8')) as {
					entries?: { status?: string }[]
				}
			).entries ?? []
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return false
		throw error
	}
	return entries.some((entry) => entry.status === 'confirmed')
}

export function styleFinal(project: Project, workId: string): boolean {
	return styleFinalGate(project.database, project.root, workId)
}

export function finalizedCards(
	project: Project,
	workId: string,
): { cardId: string; kind: 'style' | 'character'; firstChapter: boolean }[] {
	return readCards(project, workId)
		.filter((card) => card.status === 'final')
		.map(({ cardId, kind, firstChapter }) => ({ cardId, kind, firstChapter }))
}

/**
 * 画风定稿 且 全部第一章主要角色定稿的 (db, projectRoot) 变体——生产
 * 队列投影（readQueueWork）不开 Project，经它共用同一份放行判定。
 */
export function firstChapterReadyAt(
	db: DatabaseSync,
	projectRoot: string,
	workId: string,
): boolean {
	if (!styleFinalGate(db, projectRoot, workId)) return false
	const pending = db
		.prepare(
			`SELECT 1 FROM visual_card
			WHERE work_id = ? AND kind = 'character' AND first_chapter = 1 AND status != 'final'
			LIMIT 1`,
		)
		.get(workId)
	return pending === undefined
}

/** 画风定稿 且 全部第一章主要角色定稿——第一章自动开工的放行条件。 */
export function firstChapterReady(project: Project, workId: string): boolean {
	return firstChapterReadyAt(project.database, project.root, workId)
}

/** 快照组装的一次性读出：卡、版本组、修改意见与放行门。 */
export function readWorkbenchState(
	project: Project,
	workId: string,
): WorkbenchState {
	const cards = readCards(project, workId)
	return {
		cards,
		groups: readGroups(project, workId),
		notes: readNotes(project, workId),
		gates: {
			// 与 firstChapterReady 同一份判定：继承画风的续卷没有自己的
			// 画风卡行，但系列级确认条目成立时闸门照样开——否则续卷的
			// gates 永远报 false 而第一章已经开工，自相矛盾。
			styleFinal: styleFinal(project, workId),
			firstChapterReady: firstChapterReady(project, workId),
		},
	}
}

// ---- 卡注册与状态变更 ----

/**
 * 准备阶段注册工作台卡：upsert，绝不覆盖已有 status（重启重跑准备时
 * 已定稿的卡保持定稿）。`firstChapter` 跟随设定集，每次刷新成最新值。
 */
export function registerCards(
	project: Project,
	workId: string,
	cards: readonly {
		cardId: string
		kind: 'style' | 'character'
		firstChapter?: boolean
	}[],
) {
	const now = Date.now()
	const insert = project.database.prepare(
		`INSERT INTO visual_card (work_id, card_id, kind, status, first_chapter, updated_at)
		VALUES (?, ?, ?, 'draft', ?, ?)
		ON CONFLICT (work_id, card_id)
		DO UPDATE SET first_chapter = excluded.first_chapter`,
	)
	for (const card of cards)
		insert.run(workId, card.cardId, card.kind, card.firstChapter ? 1 : 0, now)
}

function readCard(
	project: Project,
	workId: string,
	cardId: string,
): WorkbenchCard | undefined {
	return readCards(project, workId).find((card) => card.cardId === cardId)
}

/**
 * 定稿（幂等）。校验：
 * - 卡必须存在（准备阶段注册过）；
 * - 角色卡定稿要求画风已定稿（门禁：visual_style_not_final）；
 * - 角色卡要求设定集里的**每套**造型都有候选版本（契约 §3「每套造型都
 *   已有候选」）：造型全集由调用方从设定集传入（数据库不知道设定集的
 *   造型列表——持久层如实无法自查，session 的 finalizeCardWithEffects
 *   是唯一命令入口，负责把全集传齐）。缺任何一套 → invalid_config
 *   「还有造型没有候选」；一套候选记录都没有时同一门禁先报没有候选。
 *   不传 costumeIds（测试与纯持久层调用）时退化为「至少一套有候选」。
 */
export function finalizeCard(
	project: Project,
	workId: string,
	cardId: string,
	costumeIds?: readonly string[],
) {
	const card = readCard(project, workId, cardId)
	if (!card) workbenchFail('invalid_config', '这张卡不存在，请刷新后重试')
	if (card.status === 'final') return // 幂等：重复定稿不是错误
	if (card.kind === 'character') {
		if (!styleFinal(project, workId))
			workbenchFail('visual_style_not_final', '画风定稿后才能定稿角色')
		const rows = project.database
			.prepare(
				`SELECT DISTINCT costume_id FROM visual_candidate
				WHERE work_id = ? AND card_id = ?`,
			)
			.all(workId, cardId) as { costume_id: string }[]
		if (!rows.length)
			workbenchFail('invalid_config', '这个角色还没有候选，不能定稿')
		if (costumeIds) {
			const versioned = new Set(rows.map((row) => row.costume_id))
			if (costumeIds.some((id) => !versioned.has(id)))
				workbenchFail('invalid_config', '还有造型没有候选，不能定稿')
		}
	}
	const now = Date.now()
	project.database
		.prepare(
			`UPDATE visual_card SET status = 'final', finalized_at = ?, updated_at = ?
			WHERE work_id = ? AND card_id = ?`,
		)
		.run(now, now, workId, cardId)
}

// ---- 重开的过期联动 ----

/**
 * 重开一张卡会把「已用它画好的图」标为过期（研究 visual-direction-ui §一，
 * 沿用 bible/staleness 的同一语义，按 asset 表行操作——过期/保留/重画的
 * 消费面（StaleAssets、usage.list、keepStaleAsset）全部以 asset 表为准）：
 *
 * - 角色卡：键落在 `<角色 id>/` 前缀下的 drawn 行（角色立绘基准与表情差分
 *   都是三段键 `<角色>/<造型>/<表情>`——地点两段键永远不会落在角色前缀下，
 *   与 staleness 的 `character` family 前缀匹配同一结论），外加 depicts
 *   记录里画了该角色的 CG（depicts 字符条目是该角色本身或其造型钉
 *   `<角色>/<造型>`——与 staleness 的 under() 双向嵌套在角色级目标下
 *   等价：目标恒为角色级前缀，反向嵌套不成立）。
 * - 画风卡：重开连锁把所有角色卡带回草稿，过期联动按全部角色卡的并集
 *   适用同一规则（画风没有自己的素材键——画风体现为每张角色图与 CG
 *   的画法，重画画风就是重画全部人物素材）。
 *
 * 只翻 asset 表里的 drawn 行：章节行尚未提交（开工前重开）时表里没有
 * 任何行，计数如实为 0；定稿时安装进登记表的 neutral 基准不是章节
 * 素材，它是候选版本历史的生效指针，由恢复/重画机制覆盖，不算
 * 「已用它画好的图」。
 */
function drawnAssetsInScope(
	project: Project,
	workId: string,
	characterIds: readonly string[],
): string[] {
	if (!characterIds.length) return []
	const rows = project.database
		.prepare(
			"SELECT asset_key, kind, depicts FROM asset WHERE work_id = ? AND status = 'drawn'",
		)
		.all(workId) as {
		asset_key: string
		kind: 'base' | 'variant' | 'cg'
		depicts: string | null
	}[]
	const inScope = (id: string) =>
		characterIds.some((target) => id === target || id.startsWith(`${target}/`))
	const stale: string[] = []
	for (const row of rows) {
		if (row.kind === 'cg') {
			if (!row.depicts) continue
			let depicts: { characters?: unknown }
			try {
				depicts = JSON.parse(row.depicts) as { characters?: unknown }
			} catch {
				continue
			}
			const characters = Array.isArray(depicts.characters)
				? depicts.characters.filter(
						(id): id is string => typeof id === 'string',
					)
				: []
			if (characters.some(inScope)) stale.push(row.asset_key)
			continue
		}
		// 三段键 `<角色>/<造型>/<表情>` 整体落在角色前缀下（inScope 的
		// startsWith 判定）；两段键是地点素材，重开角色/画风卡不动它。
		if (row.asset_key.split('/').length === 3 && inScope(row.asset_key))
			stale.push(row.asset_key)
	}
	return stale
}
/**
 * 重开会影响的已画好素材张数（重开确认对话框的「已用它画好的 N 张图
 * 会标为过期」计数来源——快照逐卡透出，与 reopenCard 实际翻的同一
 * 查询，不可能数错了才翻）。画风卡按全部角色卡并集计数。
 */
export function reopenStaleCount(
	project: Project,
	workId: string,
	cardId: string,
): number {
	const card = readCard(project, workId, cardId)
	if (!card) return 0
	const characterIds =
		card.kind === 'style'
			? readCards(project, workId)
					.filter((other) => other.kind === 'character')
					.map((other) => other.cardId)
			: [cardId]
	return drawnAssetsInScope(project, workId, characterIds).length
}

/** reopenCard 的过期联动一半：把范围内的 drawn 行翻成 stale。 */
function markReopenedAssetsStale(
	project: Project,
	workId: string,
	characterIds: readonly string[],
) {
	const keys = drawnAssetsInScope(project, workId, characterIds)
	if (!keys.length) return
	const update = project.database.prepare(
		"UPDATE asset SET status = 'stale' WHERE work_id = ? AND asset_key = ? AND status = 'drawn'",
	)
	for (const key of keys) update.run(workId, key)
}

/**
 * 重开（回到草稿，幂等）。画风卡重开连锁把所有角色卡带回草稿——
 * 规格未禁止的受控「整批重画」入口；已安装的素材文件不动，
 * 调度放行按最新状态重新等待（s2 每次重读 isCardFinal）。
 * 过期联动（本文件顶部「重开的过期联动」一节）：范围内已画好的素材
 * 行翻成 stale——角色卡管自己，画风卡按连锁的全部角色并集。
 * 返回连锁重开的角色卡 id 列表（session 快照/日志用）。
 */
export function reopenCard(
	project: Project,
	workId: string,
	cardId: string,
): string[] {
	const card = readCard(project, workId, cardId)
	if (!card) workbenchFail('invalid_config', '这张卡不存在，请刷新后重试')
	const now = Date.now()
	const cascaded =
		card.kind === 'style'
			? readCards(project, workId)
					.filter(
						(other) => other.kind === 'character' && other.status === 'final',
					)
					.map((other) => other.cardId)
			: []
	// 过期联动的范围：画风卡连锁全部角色卡（含本来就是草稿的——它们的
	// 素材同样是用这个画风画的），角色卡只管自己。
	const staleScope =
		card.kind === 'style'
			? readCards(project, workId)
					.filter((other) => other.kind === 'character')
					.map((other) => other.cardId)
			: [cardId]
	project.database
		.prepare(
			`UPDATE visual_card SET status = 'draft', finalized_at = NULL, updated_at = ?
			WHERE work_id = ? AND card_id = ?`,
		)
		.run(now, workId, cardId)
	if (cascaded.length)
		project.database
			.prepare(
				`UPDATE visual_card SET status = 'draft', finalized_at = NULL, updated_at = ?
				WHERE work_id = ? AND kind = 'character'`,
			)
			.run(now, workId)
	markReopenedAssetsStale(project, workId, staleScope)
	return cascaded
}
// ---- 版本历史 ----

/** 该组当前最大版本号；没有候选记录时 0。 */
export function latestVersion(
	project: Project,
	workId: string,
	cardId: string,
	costumeId: string,
): number {
	const row = project.database
		.prepare(
			`SELECT MAX(version) AS latest FROM visual_candidate
			WHERE work_id = ? AND card_id = ? AND costume_id = ?`,
		)
		.get(workId, cardId, costumeId) as { latest: number | null }
	return row.latest ?? 0
}

export function listVersions(
	project: Project,
	workId: string,
	cardId: string,
	costumeId: string,
): CandidateVersion[] {
	return (
		readGroups(project, workId).find(
			(group) => group.cardId === cardId && group.costumeId === costumeId,
		)?.versions ?? []
	)
}

/**
 * 写入一批新候选作为一个版本（版本号 = 当前最大 + 1），返回新版本号。
 * redraw 时调用方传 note 与 base；note 同时写入 visual_note 时间线。
 * 候选文件的绘制与落盘由调用方完成——本函数只记版本关系，且必须在
 * 文件已经写好之后调用（版本历史的诚实性：有行必有文件）。
 * 整批在一条事务里落库：候选行与时间线行要么一起落地要么都不落——
 * 中途崩溃/约束失败不留半截版本。note_id 用完整 uuid（32 hex）：
 * 短 id 的碰撞发生在行已落库之后，会以主键崩溃炸掉整个命令。
 */
export function addCandidateVersion(
	project: Project,
	workId: string,
	input: {
		cardId: string
		costumeId: string
		entries: readonly {
			cachePath: string
			source: CandidateSource
			candidateIndex?: number
		}[]
		note?: string
		base?: { version: number; candidateIndex: number }
	},
): number {
	if (!input.entries.length)
		workbenchFail('invalid_config', '一批候选至少有一张')
	const card = readCard(project, workId, input.cardId)
	if (!card) workbenchFail('invalid_config', '这张卡不存在，请刷新后重试')
	const version =
		latestVersion(project, workId, input.cardId, input.costumeId) + 1
	const now = Date.now()
	const db = project.database
	db.exec('BEGIN IMMEDIATE')
	try {
		const insert = db.prepare(
			`INSERT INTO visual_candidate
				(work_id, card_id, costume_id, version, candidate_index, cache_path, source,
					note, base_version, base_candidate_index, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		)
		input.entries.forEach((entry, index) => {
			insert.run(
				workId,
				input.cardId,
				input.costumeId,
				version,
				entry.candidateIndex ?? index + 1,
				entry.cachePath,
				entry.source,
				input.note ?? null,
				input.base?.version ?? null,
				input.base?.candidateIndex ?? null,
				now,
			)
		})
		if (input.note)
			db.prepare(
				`INSERT INTO visual_note (work_id, card_id, costume_id, note_id, note, created_at)
				VALUES (?, ?, ?, ?, ?, ?)`,
			).run(
				workId,
				input.cardId,
				input.costumeId,
				randomUUID().replaceAll('-', ''),
				input.note,
				now,
			)
		db.exec('COMMIT')
	} catch (error) {
		// Cleanup path: the insert failure itself propagates via the rethrow;
		// this only rolls back the partial version rows.
		db.exec('ROLLBACK')
		throw error
	}
	return version
}

// ---- 命令级操作（session.ts 的处理器调用）----

/**
 * 「在这张基础上改」的持久层一半：校验门禁与基底存在性，返回重画所需的
 * 基底候选信息。绘制由 session 的出图批次完成，落盘后调用
 * addCandidateVersion 记版本（本函数不写任何行——画失败了就不存在这一版）。
 * 画风卡自身（`cardId === 'style'` 的兜底样张组）豁免画风定稿门禁：
 * 样张组的全部意义就是画风未定稿的纯文字兜底作品的画风探索——对它
 * 适用门禁会让无参考作品唯一的画风迭代入口必然报错（契约 §3 的字面
 * 规则以角色造型候选为对象；修订见任务文件 Notes）。
 *
 * 空组重试（视觉门禁 W2-04 界面侧）：组还没有任何候选版本时（首批整组
 * 失败/崩溃、数据库没有版本行）没有基底可指——返回无基底形状，session
 * 按首批语义起批（人物参考沿用插图裁图通道，与首批补画同源）；版本
 * 已存在时指定候选不存在仍是调用方错误（「没有这个版本的候选」不变）。
 */
export function prepareRedraw(
	project: Project,
	workId: string,
	input: {
		cardId: string
		costumeId: string
		baseVersion: number
		baseCandidateIndex: number
		note: string
		count: number
	},
): { cachePath?: string; note: string } {
	if (input.cardId !== 'style' && !styleFinal(project, workId))
		workbenchFail('visual_style_not_final', '画风定稿后才能重画造型候选')
	const card = readCard(project, workId, input.cardId)
	if (!card) workbenchFail('invalid_config', '这张卡不存在，请刷新后重试')
	const firstBatch = !latestVersion(
		project,
		workId,
		input.cardId,
		input.costumeId,
	)
	// 空组重试（首批整组失败/崩溃后没有任何候选版本）没有基底可指、
	// 也没有修改意见可写——豁免 note 非空校验并代写一句事实描述
	// （直进模型提示词的指令属后端职责，UI 不代写模型指令）。
	if (!input.note.trim() && !firstBatch)
		workbenchFail('invalid_config', '修改意见不能为空')
	const row = project.database
		.prepare(
			`SELECT cache_path FROM visual_candidate
			WHERE work_id = ? AND card_id = ? AND costume_id = ?
				AND version = ? AND candidate_index = ?`,
		)
		.get(
			workId,
			input.cardId,
			input.costumeId,
			input.baseVersion,
			input.baseCandidateIndex,
		) as { cache_path: string } | undefined
	if (!row) {
		if (firstBatch) return { note: input.note.trim() || '重出这套造型的候选' }
		workbenchFail('invalid_config', '没有这个版本的候选，请刷新后重试')
	}
	return { cachePath: row.cache_path, note: input.note }
}

/**
 * 恢复旧版：把生效指针移到该版本的指定候选，返回被恢复候选的工程内路径。
 * 安装（覆盖写 asset-registry 指向的立绘文件）由 session 走 install.ts 的
 * adopt 路径完成——先装成功再动指针，调用方按这个顺序来；本函数只做
 * 校验与指针写入，供调用方在安装成功后调用。
 */
export function markCurrentVersion(
	project: Project,
	workId: string,
	input: {
		cardId: string
		costumeId: string
		version: number
		candidateIndex: number
	},
) {
	project.database
		.prepare(
			`INSERT INTO visual_current (work_id, card_id, costume_id, version, candidate_index, updated_at)
			VALUES (?, ?, ?, ?, ?, ?)
			ON CONFLICT (work_id, card_id, costume_id)
			DO UPDATE SET version = excluded.version, candidate_index = excluded.candidate_index,
				updated_at = excluded.updated_at`,
		)
		.run(
			workId,
			input.cardId,
			input.costumeId,
			input.version,
			input.candidateIndex,
			Date.now(),
		)
}

/** 恢复旧版的校验一半：版本/候选必须存在，返回工程内候选路径。 */
export function resolveVersionCandidate(
	project: Project,
	workId: string,
	input: {
		cardId: string
		costumeId: string
		version: number
		candidateIndex: number
	},
): { cachePath: string } {
	const row = project.database
		.prepare(
			`SELECT cache_path FROM visual_candidate
			WHERE work_id = ? AND card_id = ? AND costume_id = ?
				AND version = ? AND candidate_index = ?`,
		)
		.get(
			workId,
			input.cardId,
			input.costumeId,
			input.version,
			input.candidateIndex,
		) as { cache_path: string } | undefined
	if (!row) workbenchFail('invalid_config', '没有这个版本的候选，请刷新后重试')
	return { cachePath: row.cache_path }
}

// ---- 永久性失败标记（visual-direction 任务 18）----

type GroupFailureRow = {
	card_id: string
	costume_id: string
	reason: PermanentFailureReason
	message: string
	failed_count: number
	model_key: string
	updated_at: number
}

export function readGroupFailures(
	project: Project,
	workId: string,
): GroupPermanentFailure[] {
	const rows = project.database
		.prepare(
			`SELECT card_id, costume_id, reason, message, failed_count, model_key, updated_at
			FROM visual_group_failure WHERE work_id = ?`,
		)
		.all(workId) as GroupFailureRow[]
	return rows.map((row) => ({
		cardId: row.card_id,
		costumeId: row.costume_id,
		reason: row.reason,
		message: row.message,
		failedCount: row.failed_count,
		modelKey: row.model_key,
		updatedAt: row.updated_at,
	}))
}

export function hasGroupFailure(
	project: Project,
	workId: string,
	cardId: string,
	costumeId: string,
): boolean {
	return (
		project.database
			.prepare(
				`SELECT 1 FROM visual_group_failure
				WHERE work_id = ? AND card_id = ? AND costume_id = ?`,
			)
			.get(workId, cardId, costumeId) !== undefined
	)
}

/**
 * 记录或刷新某造型组的永久性失败标记（模型不支持或内容审核拒绝）。
 * 外键依赖 visual_card：卡未注册时静默跳过，避免在无卡边界炸掉批次。
 */
export function markGroupPermanentFailure(
	project: Project,
	workId: string,
	input: {
		cardId: string
		costumeId: string
		reason: PermanentFailureReason
		message: string
		failedCount: number
		modelKey: string
	},
): void {
	if (!readCard(project, workId, input.cardId)) return
	project.database
		.prepare(
			`INSERT INTO visual_group_failure
				(work_id, card_id, costume_id, reason, message, failed_count, model_key, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)
			ON CONFLICT (work_id, card_id, costume_id)
			DO UPDATE SET
				reason = excluded.reason,
				message = excluded.message,
				failed_count = excluded.failed_count,
				model_key = excluded.model_key,
				updated_at = excluded.updated_at`,
		)
		.run(
			workId,
			input.cardId,
			input.costumeId,
			input.reason,
			input.message,
			Math.max(1, input.failedCount),
			input.modelKey,
			Date.now(),
		)
}

export function clearGroupFailure(
	project: Project,
	workId: string,
	cardId: string,
	costumeId: string,
): void {
	project.database
		.prepare(
			`DELETE FROM visual_group_failure
			WHERE work_id = ? AND card_id = ? AND costume_id = ?`,
		)
		.run(workId, cardId, costumeId)
}

/**
 * 清理与当前图片模型不匹配的陈旧标记，返回被清理的 (cardId, costumeId) 列表。
 */
export function clearStaleGroupFailures(
	project: Project,
	workId: string,
	modelKey: string,
): { cardId: string; costumeId: string }[] {
	const stale = project.database
		.prepare(
			`SELECT card_id, costume_id FROM visual_group_failure
			WHERE work_id = ? AND model_key <> ?`,
		)
		.all(workId, modelKey) as { card_id: string; costume_id: string }[]
	if (!stale.length) return []
	project.database
		.prepare(
			`DELETE FROM visual_group_failure
			WHERE work_id = ? AND model_key <> ?`,
		)
		.run(workId, modelKey)
	return stale.map((row) => ({
		cardId: row.card_id,
		costumeId: row.costume_id,
	}))
}
