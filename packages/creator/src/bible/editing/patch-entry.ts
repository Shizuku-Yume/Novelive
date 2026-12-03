import { formatVersion, projectFiles } from '@novelive/format/model'
import type { CommandInput, CommandOutput, Proposal } from '../../contract'
import {
	recordHistory,
	withResourceLock,
	writeAuditedFiles,
} from '../../editor/history/storage'
import { isFsError } from '../../fs-error'
import type { Project } from '../../project'
import { readCommittedBible } from '../../synthesis/patch'
import { prepareStaleness } from '../staleness'
import { bibleRevision } from './index'
import { prepareBiblePatch } from './patch'
import { fileFor } from './sources'

type PatchInput = CommandInput<'bible.patch'>
type PatchOutput = CommandOutput<'bible.patch'>
type Category = PatchInput['category']
// prepareBiblePatch 的负载类型：提议负载中提取的设定/术语候选。
// 直接编辑复用同一份校验与合并逻辑；编辑后的条目与候选条目同为
// schema 验证过的形状，但 TS 无法从 unknown 记录推导，此处命名一次。
type PatchPayload = Extract<Proposal['payload'], { kind: 'bible' | 'glossary' }>

/**
 * 输出分类（复数）到设定集内部 kind（单数）的映射。
 * 设定集文件按 kind 组织；契约面向创作者用分类名。
 */
const kindFor = {
	characters: 'character',
	locations: 'location',
	relations: 'relation',
	timeline: 'timeline',
	foreshadowing: 'foreshadowing',
	styles: 'style',
	glossary: 'glossary',
} as const satisfies Record<Category, string>

/**
 * 每类条目允许直接编辑的字段：
 * - 顶层文本字段（`identity`、`description` …），空字符串清除可选字段
 * - 嵌套文本（`appearance.description`）
 * - 列表项描述（`costumes` / `expressions` / `variants`，路径 `<list>.<id>`）
 */
const patchableFields: Record<Category, readonly string[]> = {
	characters: [
		'identity',
		'personality',
		'speech',
		'appearance.description',
		'costumes',
		'expressions',
	],
	locations: ['description', 'variants'],
	relations: ['description'],
	timeline: ['event', 'storyTime'],
	foreshadowing: ['description'],
	styles: ['description', 'narration'],
	glossary: ['pronunciation', 'note'],
}

const listFields: Record<string, true> = {
	costumes: true,
	expressions: true,
	variants: true,
}

function validation(message: string): never {
	throw { code: 'validation', message }
}

type MutableEntry = Record<string, unknown>

function listItems(value: unknown): MutableEntry[] {
	if (!Array.isArray(value)) return []
	return value.filter(
		(item): item is MutableEntry => typeof item === 'object' && item !== null,
	)
}

/**
 * Applies one category's allowed field edits onto the entry copy.
 * Field paths: plain (`description`), nested (`appearance.description`) or
 * list-item (`costumes.<costumeId>` → that item's `description`). An empty
 * top-level value clears the optional field; list-item and appearance
 * descriptions must stay non-empty.
 */
function applyFieldChanges(
	entry: MutableEntry,
	category: Category,
	changes: Record<string, string>,
) {
	const allowed = patchableFields[category]
	for (const [field, value] of Object.entries(changes)) {
		const segments = field.split('.')
		const [head, nested] = segments
		if (!allowed.includes(head) && !allowed.includes(field))
			validation(`字段 ${field} 不支持直接编辑。`)
		if (listFields[head]) {
			if (segments.length !== 2 || !nested)
				validation(`字段 ${field} 的写法应为 ${head}.<条目 ID>。`)
			const item = listItems(entry[head]).find(
				(candidate) => candidate.id === nested,
			)
			if (!item) validation(`找不到 ${head} 条目 ${nested}。`)
			if (!value.trim()) validation('造型、表情与变体的描述不能为空。')
			item.description = value
			continue
		}
		if (segments.length === 2) {
			if (!value.trim()) validation('外貌描述不能为空。')
			const current = entry[head]
			if (typeof current === 'object' && current !== null) {
				const record: MutableEntry = current as MutableEntry
				record[nested] = value
			} else entry[head] = { [nested]: value }
			continue
		}
		if (segments.length !== 1) validation(`字段 ${field} 的路径层级不受支持。`)
		if (!value.trim()) delete entry[head]
		else entry[head] = value
	}
}

function failStale(): never {
	throw {
		code: 'stale_revision',
		message: '设定集已变更，请刷新后重试。',
	}
}

async function seriesChapters(project: Project): Promise<Set<string>> {
	const series = await project.read(projectFiles.series)
	const chapters = new Set<string>()
	for (const volumeId of series.volumeIds) {
		const volume = await project.read(projectFiles.volume(volumeId))
		for (const workId of volume.workIds) {
			const work = await project.read(projectFiles.work(volumeId, workId))
			for (const chapterId of work.chapterIds) chapters.add(chapterId)
		}
	}
	return chapters
}

/**
 * Audited direct edit of one bible entry's description fields (BI-5): no
 * model round-trip — the creator's text is the patch. The whole-bible
 * optimistic revision guards against concurrent proposal/synthesis writes;
 * the write reuses the proposal machinery (`prepareBiblePatch` validation,
 * per-entry collection files, staleness propagation) and records a history
 * row so the edit is visible in `editor.history`.
 *
 * 同一 id 可能同时存在已确认与候选两个版本（同文件并存）：直接编辑只
 * 落在已确认版本上；只有候选的条目先拒绝——处置候选之后再来编辑。
 */
export async function patchBibleEntry(
	project: Project,
	input: PatchInput,
): Promise<PatchOutput> {
	return withResourceLock(project, 'bible', async () => {
		const kind = kindFor[input.category]
		// volumeId 不是装饰：编辑影响的是这部作品所属卷的设定集视图，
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
		if (bibleRevision(before) !== input.expectedRevision) failStale()
		const entries = before[kind] as MutableEntry[]
		const current = entries
			.filter((entry) => entry.id === input.entryId)
			.sort((a, b) =>
				a.status === b.status ? 0 : a.status === 'confirmed' ? -1 : 1,
			)[0]
		if (!current)
			throw { code: 'not_found', message: '找不到这条设定，可能已被移除。' }
		// 候选不是已确认内容：直接编辑落在它头上，过期传播会把制作素材
		// 标过期，可创作端还没决定采用这条候选——编辑与制作互相打架。
		// 先在「候选与冲突」里处置（接受/拒绝），再编辑确认版本。
		if (current.status !== 'confirmed')
			validation('这条设定还是候选，请先在候选与冲突中处置，再编辑已确认内容。')
		const edited = structuredClone(current)
		applyFieldChanges(edited, input.category, input.changes)
		const previousText = JSON.stringify(current)
		const nextText = JSON.stringify(edited)
		if (previousText === nextText) return { revision: input.expectedRevision }

		// 复用候选补丁机制做参照与结构校验：直接编辑不允许写出
		// 候选应用也写不出的非法状态（未知章节/角色引用等）。
		const chapters = await seriesChapters(project)
		const update: PatchPayload = (
			kind === 'glossary'
				? {
						kind: 'glossary',
						volumeId: input.volumeId,
						expectedRevision: input.expectedRevision,
						changes: [edited],
					}
				: {
						kind: 'bible',
						volumeId: input.volumeId,
						expectedRevision: input.expectedRevision,
						changes: [{ kind, op: 'update', entry: edited }],
					}
		) as PatchPayload
		try {
			prepareBiblePatch(before, update, chapters)
		} catch (error) {
			if (error instanceof Error) validation(error.message)
			throw error
		}

		const after = structuredClone(before)
		const target = (after[kind] as MutableEntry[]).find(
			(entry) => entry.id === input.entryId && entry.status === current.status,
		)
		if (!target)
			throw { code: 'not_found', message: '找不到这条设定，可能已被移除。' }
		for (const key of Object.keys(target)) delete target[key]
		Object.assign(target, edited)

		const updateStaleness = await prepareStaleness(project, before, after)
		const file = fileFor(kind, input.entryId)
		const collection =
			kind === 'character' || kind === 'location'
				? (after[kind] as MutableEntry[]).filter(
						(entry) => entry.id === input.entryId,
					)
				: (after[kind] as MutableEntry[])
		await writeAuditedFiles(
			project,
			[
				[
					file,
					`${JSON.stringify({ formatVersion, entries: collection }, null, '\t')}\n`,
				],
			],
			() => {
				updateStaleness()
				recordHistory(project, input.workId, {
					origin: 'creator',
					kind: `bible-patch:${kind}`,
					previous: previousText,
					next: nextText,
				})
			},
		)
		return { revision: bibleRevision(after) }
	})
}
