import {
	type BiblePatch,
	type Character,
	type ForeshadowingEntry,
	formatVersion,
	type GlossaryPatch,
	type Location,
	projectFiles,
	type Relation,
	type Style,
	type TimelineEntry,
} from '@novelive/format/model'
import type { CommandInput, CommandOutput } from '../../contract'
import {
	ProjectStore,
	withResourceLock,
	writeAuditedFiles,
} from '../../domain/project'
import { isFsError } from '../../fs-error'
import type { Project } from '../../project'
import { type Bible, readCommittedBible, validatePatch } from '../patch'
import { bibleRevision } from './index'
import { fileFor } from './sources'

export type BiblePatchPayload =
	| {
			kind: 'bible'
			volumeId: string
			expectedRevision: string
			changes: BiblePatch
	  }
	| {
			kind: 'glossary'
			volumeId: string
			expectedRevision: string
			changes: GlossaryPatch
	  }

type Kind = keyof Bible
type Entry =
	| Character
	| Location
	| Relation
	| TimelineEntry
	| ForeshadowingEntry
	| Style
	| GlossaryPatch[number]
type Payload = BiblePatchPayload
type MutableEntry = Record<string, unknown>
type ConfirmInput = CommandInput<'bible.confirmBatch'>
type ConfirmOutput = CommandOutput<'bible.confirmBatch'>
type Category = NonNullable<ConfirmInput['category']>

/**
 * 输出分类（复数）到设定集内部 kind（单数）的映射，与 patch-entry 共用。
 * 设定集文件按 kind 组织；契约面向创作者用分类名。
 */
export const kindFor = {
	characters: 'character',
	locations: 'location',
	relations: 'relation',
	timeline: 'timeline',
	foreshadowing: 'foreshadowing',
	styles: 'style',
	glossary: 'glossary',
} as const satisfies Record<Category, string>

export function prepareBiblePatch(
	bible: Bible,
	payload: Payload,
	chapters: ReadonlySet<string>,
) {
	const patch = payload.kind === 'bible' ? payload.changes : []
	const scoped = patch.find(
		(change) => change.op !== 'none' && change.observedChapter,
	)
	if (scoped)
		throw new Error(
			`此候选限定于章节 ${scoped.observedChapter}，暂不支持按章应用；仅可拒绝，不能覆盖全局设定。`,
		)
	validatePatch(
		bible,
		patch,
		payload.kind === 'glossary' ? payload.changes : [],
		chapters,
		chapters,
		false,
	)
	const after = structuredClone(bible)
	const touched = new Set<Kind>()
	const changes =
		payload.kind === 'bible'
			? payload.changes
			: payload.changes.map((entry) => ({
					kind: 'glossary' as const,
					op: 'update' as const,
					entry,
				}))
	for (const { kind, op, entry } of changes) {
		if (op === 'none') continue
		touched.add(kind)
		const entries = after[kind] as Entry[]
		const index = entries.findIndex(({ id }) => id === entry.id)
		if (op === 'delete') {
			if (index >= 0) entries.splice(index, 1)
			continue
		}
		let confirmed: Entry
		if (kind === 'character') {
			const { conflict: _, ...fields } = entry
			confirmed = {
				...fields,
				aliases: entry.aliases ?? after.character[index]?.aliases ?? [],
				status: 'confirmed',
			}
		} else {
			const { conflict: _, ...fields } = entry
			confirmed = { ...fields, status: 'confirmed' }
		}
		if (index >= 0) entries[index] = confirmed
		else entries.push(confirmed)
	}
	const remaining = (Object.keys(after) as Kind[]).flatMap((kind) =>
		kind === 'glossary'
			? []
			: after[kind].map((entry) => ({ kind, op: 'update', entry })),
	) as BiblePatch
	validatePatch(after, remaining, after.glossary, chapters, chapters, false)
	return { after, touched }
}

/**
 * 条目「未决冲突」的判定：这部作品当前卷下存在未处置（pending）的设定/术语
 * 提议，且其负载的改动落在该 kind+id 上。冲突提议由 bridgeBibleSources 从按卷
 * 综合结果的 `conflicts` / `glossaryConflicts` 隔离区桥接而来（综合补丁与已确认
 * 条目冲突时不写进设定集，而是留在 synthesis.json 等创作者处置）；创作者与
 * Agent 在对话里提出的未决提议同样算作未决冲突——批量确认与直接编辑都不应
 * 抢在创作者处置提议之前改写同一条目。提议被接受/拒绝后状态翻转，条目随即
 * 恢复可确认；synthesis.json 里的冲突记录是历史快照、不随处置变化，不能作为
 * 判定来源。
 */
export async function pendingConflictTargets(
	project: Project,
	workId: string,
	volumeId: string,
): Promise<Set<string>> {
	const rows = project.database
		.prepare(
			"SELECT target_id, summary_json FROM proposal WHERE work_id = ? AND status = 'pending' AND target_kind = 'bible'",
		)
		.all(workId) as Array<{ target_id: string; summary_json: string }>
	const targets = new Set<string>()
	for (const row of rows) {
		const parsed = JSON.parse(String(row.summary_json)) as {
			payload?: Payload
			volumeId?: string
		}
		const payload = parsed.payload
		if (payload && (payload.kind === 'bible' || payload.kind === 'glossary')) {
			if (payload.volumeId !== volumeId) continue
			if (payload.kind === 'bible')
				for (const change of payload.changes)
					if (change.op !== 'none')
						targets.add(`${change.kind}/${change.entry.id}`)
			if (payload.kind === 'glossary')
				for (const entry of payload.changes) targets.add(`glossary/${entry.id}`)
			continue
		}
		if (parsed.volumeId && parsed.volumeId !== volumeId) continue
		if (row.target_id.includes(':')) {
			const [kind, id] = row.target_id.split(':', 2)
			if (kind && id) targets.add(`${kind}/${id}`)
		} else if (row.target_id.includes('/')) {
			targets.add(row.target_id)
		}
	}
	return targets
}

function failStale(): never {
	throw {
		code: 'stale_revision',
		message: '设定集已变更，请刷新后重试。',
	}
}

/**
 * 批量确认候选条目（bible.confirmBatch）：在 bible 资源锁内做一次乐观版本
 * 检查，把选中的无冲突候选一次性提升为已确认，单批审计写入、单个事件。
 *
 * 跳过规则（id 进 skippedConflictIds，保持候选状态）：
 * - 有未决冲突提议落在这条目上（见 pendingConflictTargets）；
 * - 同 kind+id 已并存一个已确认版本——这条候选本身就是与已确认版本相左的
 *   另一版本，盲目提升会写出两个同 id 的已确认条目，须先处置冲突；
 * - 候选自身带 `conflict` 冲突标记（冲突版本的 schema 记号，正常综合不写进
 *   可用条目，出现时即视为未决冲突）。
 * 显式清单里已确认或不存在的条目静默跳过（幂等、可重试）：不计数、不进
 * 任何输出列表、不算错误。confirmedCount 只计真正从候选提升为已确认的条目。
 *
 * 过期传播故意不做（patch-entry 对它做的原因是文本字段编辑会动作画输入）：
 * 确认只翻转 status 元数据，外貌/描述等作画输入一个字不动——stalePrefixes
 * 对比的字段没有任何变化，跑了也是空调用。
 */
export async function confirmBibleBatch(
	project: Project,
	input: ConfirmInput,
): Promise<ConfirmOutput> {
	return withResourceLock(project, 'bible', async () => {
		// volumeId 不是装饰：确认影响的是这部作品所属卷的设定集视图，
		// 卷必须真实存在且包含这部作品，否则写进历史/事件的卷号是错的。
		const volume = await project
			.read(projectFiles.volume(input.volumeId))
			.catch((error: unknown) => {
				if (isFsError(error, 'ENOENT'))
					throw { code: 'not_found', message: '工程中找不到这部作品或卷。' }
				throw error
			})
		if (!volume.workIds.includes(input.workId))
			throw { code: 'not_found', message: '工程中找不到这部作品或卷。' }
		const before = await readCommittedBible(project)
		// 先把当前综合结果的冲突提议桥接进库（与 getBible 同一前置步骤）：
		// 冲突提议不落库就拿它当判定依据会漏掉最新一次综合的隔离区。
		if (bibleRevision(before) !== input.expectedRevision) failStale()
		const conflicted = await pendingConflictTargets(
			project,
			input.workId,
			input.volumeId,
		)

		// 目标选择：显式清单优先（此时 category 被忽略）；否则按 category
		// 扫全部候选，category 缺省时扫所有分类（含术语表）。
		const requested = new Map<string, { kind: Kind; id: string }>()
		const offer = (kind: Kind, id: string) =>
			requested.set(`${kind}/${id}`, { kind, id })
		if (input.entries)
			for (const { kind, id } of input.entries) offer(kindFor[kind], id)
		else {
			const kinds = input.category
				? [kindFor[input.category]]
				: (Object.values(kindFor) as Kind[])
			for (const kind of new Set(kinds))
				for (const entry of before[kind] as MutableEntry[])
					if (entry.status === 'candidate') offer(kind, String(entry.id))
		}

		const after = structuredClone(before)
		const skippedConflictIds = new Set<string>()
		let confirmedCount = 0
		const touched = new Map<Kind, Set<string>>()
		for (const { kind, id } of requested.values()) {
			const versions = (after[kind] as MutableEntry[]).filter(
				(entry) => entry.id === id,
			)
			const candidates = versions.filter(
				(entry) => entry.status === 'candidate',
			)
			// 已确认或不存在的条目是静默无操作：批量确认幂等可重试。
			if (!candidates.length) continue
			if (
				conflicted.has(`${kind}/${id}`) ||
				versions.some((entry) => entry.status === 'confirmed') ||
				candidates.some(
					(entry) =>
						typeof entry.conflict === 'string' && entry.conflict !== '',
				)
			) {
				skippedConflictIds.add(id)
				continue
			}
			for (const entry of candidates) {
				entry.status = 'confirmed'
				confirmedCount++
			}
			const ids = touched.get(kind) ?? new Set<string>()
			ids.add(id)
			touched.set(kind, ids)
		}
		if (!confirmedCount)
			return {
				revision: input.expectedRevision,
				confirmedCount: 0,
				skippedConflictIds: [...skippedConflictIds],
			}

		const writes = new Map<string, string>()
		for (const [kind, ids] of touched) {
			if (kind === 'character' || kind === 'location')
				for (const id of ids)
					writes.set(
						fileFor(kind, id),
						`${JSON.stringify(
							{
								formatVersion,
								entries: (after[kind] as MutableEntry[]).filter(
									(entry) => entry.id === id,
								),
							},
							null,
							'\t',
						)}\n`,
					)
			else
				writes.set(
					fileFor(kind, ''),
					`${JSON.stringify({ formatVersion, entries: after[kind] }, null, '\t')}\n`,
				)
		}
		await writeAuditedFiles(project, writes, () => {
			new ProjectStore(project.database).sessions.recordChange({
				workId: input.workId,
				role: 'archivist',
				anchorKind: 'bible',
				anchorId: input.volumeId,
				title: '确认设定条目',
				summary: `已确认 ${confirmedCount} 条设定`,
				change: {
					kind: 'text',
					before: `${confirmedCount} 条候选`,
					after: `${confirmedCount} 条已确认`,
				},
			})
		})
		return {
			revision: bibleRevision(after),
			confirmedCount,
			skippedConflictIds: [...skippedConflictIds],
		}
	})
}
