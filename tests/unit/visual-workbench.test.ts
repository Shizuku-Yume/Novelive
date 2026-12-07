import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import { formatVersion, projectFiles } from '@novelive/format/model'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import {
	applyBibleProposal,
	bibleRevision,
} from '../../packages/creator/src/bible/editing'
import { projectProposals } from '../../packages/creator/src/chat/project'
import {
	approvePending,
	ChatStore,
} from '../../packages/creator/src/chat/store'
import { commands } from '../../packages/creator/src/contract'
import { productionSnapshotSchema } from '../../packages/creator/src/contract/production'
import { Project } from '../../packages/creator/src/project'
import {
	addCandidateVersion,
	finalizeCard,
	firstChapterReady,
	isCardFinal,
	latestVersion,
	listVersions,
	markCurrentVersion,
	prepareRedraw,
	readWorkbenchState,
	registerCards,
	reopenCard,
	resolveVersionCandidate,
	styleFinal,
} from '../../packages/creator/src/project/visual-workbench'
import { ChapterScheduler } from '../../packages/creator/src/scheduler/chapter'
import { readBible } from '../../packages/creator/src/synthesis/patch'
import { ref, seed } from '../fixtures/project-schema/seed'
import { ScriptedWorker } from '../fixtures/scheduler/m1b/worker'

let directory: string
let project: Project

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), 'novelive-visual-workbench-'))
	await seed(join(directory, 'project'))
	project = await Project.open(join(directory, 'project'))
})
afterEach(async () => {
	project.close()
	await rm(directory, { recursive: true, force: true })
})

const { workId } = ref

function writeCandidateFile(cachePath: string) {
	return project.writeFile(cachePath, `candidate-${cachePath}`)
}

/** workbenchFail 抛的是 {code, message} 普通对象（不是 Error 实例）——
 * 同步捕获后按 code 断言（与 visual-workbench-state.test.ts 同一约定）。 */
function failCode(run: () => unknown): string {
	try {
		run()
	} catch (error) {
		if (typeof error === 'object' && error !== null && 'code' in error)
			return String(error.code)
		throw error
	}
	throw new Error('预期抛错却正常返回')
}

// ---- 卡状态：草稿 → 定稿 → 重开 ----

test('cards start draft, finalize flips status idempotently, reopen cascades from style to characters', async () => {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style', firstChapter: false },
		{ cardId: 'traveler', kind: 'character', firstChapter: true },
	])
	let state = readWorkbenchState(project, workId)
	expect(state.cards).toEqual([
		{
			cardId: 'style',
			kind: 'style',
			status: 'draft',
			firstChapter: false,
		},
		{
			cardId: 'traveler',
			kind: 'character',
			status: 'draft',
			firstChapter: true,
		},
	])
	expect(state.gates).toEqual({ styleFinal: false, firstChapterReady: false })

	// 角色定稿在画风未定稿时被门禁拦下。
	expect(failCode(() => finalizeCard(project, workId, 'traveler'))).toBe(
		'visual_style_not_final',
	)

	// 角色卡要有候选才能定稿：先给一套造型记一个版本。
	await writeCandidateFile('candidates/traveler/default/v1/1.webp')
	addCandidateVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		entries: [
			{ cachePath: 'candidates/traveler/default/v1/1.webp', source: 'batch' },
		],
	})
	expect(failCode(() => finalizeCard(project, workId, 'traveler'))).toBe(
		'visual_style_not_final',
	)

	finalizeCard(project, workId, 'style')
	expect(styleFinal(project, workId)).toBe(true)
	expect(isCardFinal(project, workId, 'style')).toBe(true)
	// 重复定稿幂等，不是错误。
	finalizeCard(project, workId, 'style')

	// 画风定稿后角色可以定稿；第一章主要角色定稿后 firstChapterReady 变 true。
	expect(firstChapterReady(project, workId)).toBe(false)
	finalizeCard(project, workId, 'traveler')
	expect(firstChapterReady(project, workId)).toBe(true)
	state = readWorkbenchState(project, workId)
	expect(state.gates).toEqual({ styleFinal: true, firstChapterReady: true })
	const traveler = state.cards.find((card) => card.cardId === 'traveler')
	expect(traveler?.status).toBe('final')
	expect(traveler?.finalizedAt).toBeTypeOf('number')

	// 重开角色卡只影响自己。
	reopenCard(project, workId, 'traveler')
	expect(isCardFinal(project, workId, 'traveler')).toBe(false)
	expect(styleFinal(project, workId)).toBe(true)

	// 重开画风卡连锁把全部已定稿角色卡带回草稿。
	finalizeCard(project, workId, 'traveler')
	const cascaded = reopenCard(project, workId, 'style')
	expect(cascaded).toEqual(['traveler'])
	state = readWorkbenchState(project, workId)
	expect(state.gates).toEqual({ styleFinal: false, firstChapterReady: false })
	expect(state.cards.find((card) => card.cardId === 'traveler')?.status).toBe(
		'draft',
	)
})

test('finalize and reopen reject unknown cards', () => {
	expect(failCode(() => finalizeCard(project, workId, 'missing'))).toBe(
		'invalid_config',
	)
	expect(failCode(() => reopenCard(project, workId, 'missing'))).toBe(
		'invalid_config',
	)
})

test('character without any candidate version cannot finalize', () => {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style', firstChapter: false },
		{ cardId: 'traveler', kind: 'character', firstChapter: false },
	])
	finalizeCard(project, workId, 'style')
	expect(failCode(() => finalizeCard(project, workId, 'traveler'))).toBe(
		'invalid_config',
	)
})

// ---- firstChapter 语义：后出场的主要角色不堵第一章（gate rework，2026-12-07）----

test('a major character first appearing in a later chapter registers as firstChapter:false and does not block firstChapterReady', async () => {
	// 注册语义本身（session 的 workbenchCharacterCards 按同一份规则发卡）：
	// 第一章出场的标 true，第五章才出场的主要角色标 false——它是「其余
	// 角色」分组的载体，绝不能进第一章开工闸门。
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style' },
		{ cardId: 'traveler', kind: 'character', firstChapter: true },
		// latecomer：第五章才出场的主要角色——注册即 firstChapter: false。
		{ cardId: 'latecomer', kind: 'character', firstChapter: false },
	])

	await writeCandidateFile('candidates/traveler/default/v1/1.webp')
	addCandidateVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		entries: [
			{ cachePath: 'candidates/traveler/default/v1/1.webp', source: 'batch' },
		],
	})
	finalizeCard(project, workId, 'style')
	finalizeCard(project, workId, 'traveler')
	// latecomer 仍是草稿：firstChapterReady 照样成立——闸门只等
	// first_chapter=1 的卡，后出场角色在工作台里继续调。
	expect(isCardFinal(project, workId, 'latecomer')).toBe(false)
	expect(firstChapterReady(project, workId)).toBe(true)
})

test('a late-appearing character card holds its images at the per-character dispatch gate until finalized', async () => {
	// 逐角色门禁（draw-dispatch，contract Revision (s2) §2）因注册修复而
	// 真实生效：latecomer 有卡行（firstChapter false）且未定稿——用到它的
	// 表情保持排队；已开工的第一章不等它（第一章开工闸门里根本没有它）。
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style' },
		{ cardId: 'traveler', kind: 'character', firstChapter: true },
		{ cardId: 'latecomer', kind: 'character', firstChapter: false },
	])
	await writeCandidateFile('candidates/traveler/default/v1/1.webp')
	addCandidateVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		entries: [
			{ cachePath: 'candidates/traveler/default/v1/1.webp', source: 'batch' },
		],
	})
	finalizeCard(project, workId, 'style')
	finalizeCard(project, workId, 'traveler')
	expect(firstChapterReady(project, workId)).toBe(true)

	// 造型基准在定稿时已安装（installCostumeCandidate 写 asset-registry）：
	// 直接落 drawn 基准行，表情差分的 base_status 门禁由此放行——被测的
	// 是逐角色定稿门禁，不是基准依赖（与 visual-workbench-scheduling 同一
	// 固定装置）。
	for (const key of ['traveler/default/neutral', 'latecomer/default/neutral'])
		project.database
			.prepare(
				`INSERT INTO asset (work_id, asset_key, kind, status)
				VALUES (?, ?, 'base', 'drawn')`,
			)
			.run(workId, key)
	const worker = new ScriptedWorker({
		[ref.chapterId]: [
			{
				assetId: 'traveler/default/neutral/smile',
				kind: 'expression',
				baseAssetId: 'traveler/default/neutral',
			},
			{
				assetId: 'latecomer/default/neutral/smile',
				kind: 'expression',
				baseAssetId: 'latecomer/default/neutral',
			},
		],
	})
	const queue = new ChapterScheduler(project.database, worker, {
		slot: undefined,
	})
	try {
		queue.start(workId, [ref.chapterId])
		queue.confirmVisual(workId)
		await vi.waitFor(async () => {
			await queue.idle()
			expect(worker.count('draw:traveler/default/neutral/smile')).toBe(1)
		})
		// latecomer 未定稿：用到它的图被门禁拦在 queued——第一章照常制作，
		// 它的图等角色定稿（spec：其余角色定稿后用到它的图才开工）。
		expect(worker.count('draw:latecomer/default/neutral/smile')).toBe(0)
		expect(
			project.database
				.prepare(
					"SELECT status FROM task WHERE kind = 'image' AND ref_id = 'latecomer/default/neutral/smile'",
				)
				.get(),
		).toMatchObject({ status: 'queued' })

		// 定稿后下一次派发即放行（派发循环现读 visual_card，不需要事件）。
		await writeCandidateFile('candidates/latecomer/default/v1/1.webp')
		addCandidateVersion(project, workId, {
			cardId: 'latecomer',
			costumeId: 'default',
			entries: [
				{
					cachePath: 'candidates/latecomer/default/v1/1.webp',
					source: 'batch',
				},
			],
		})
		finalizeCard(project, workId, 'latecomer')
		queue.wake()
		await vi.waitFor(async () => {
			await queue.idle()
			expect(worker.count('draw:latecomer/default/neutral/smile')).toBe(1)
		})
	} finally {
		queue.dispose()
	}
})
test('finalizeCard with the bible costume list rejects a character whose other costumes have no candidates', async () => {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style', firstChapter: false },
		{ cardId: 'traveler', kind: 'character', firstChapter: true },
	])
	finalizeCard(project, workId, 'style')
	// 设定集里 traveler 有两套造型（default/formal），只有 default 有候选：
	// 契约 §3「每套造型都已有候选」——缺任何一套都 invalid_config。
	await writeCandidateFile('candidates/traveler/default/v1/1.webp')
	addCandidateVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		entries: [
			{ cachePath: 'candidates/traveler/default/v1/1.webp', source: 'batch' },
		],
	})
	expect(
		failCode(() =>
			finalizeCard(project, workId, 'traveler', ['default', 'formal']),
		),
	).toBe('invalid_config')

	// 补齐第二套后同一全集定稿通过。
	await writeCandidateFile('candidates/traveler/formal/v1/1.webp')
	addCandidateVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'formal',
		entries: [
			{ cachePath: 'candidates/traveler/formal/v1/1.webp', source: 'batch' },
		],
	})
	finalizeCard(project, workId, 'traveler', ['default', 'formal'])
	expect(isCardFinal(project, workId, 'traveler')).toBe(true)
})

test('addCandidateVersion is transactional: a failing entry leaves no partial version', async () => {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style', firstChapter: false },
		{ cardId: 'traveler', kind: 'character', firstChapter: true },
	])
	// candidateIndex 显式重复（1, 1）撞主键：第二行插入失败时整个版本
	// 必须回滚——不留半截版本（事务语义）。
	expect(() =>
		addCandidateVersion(project, workId, {
			cardId: 'traveler',
			costumeId: 'default',
			entries: [
				{
					cachePath: 'candidates/traveler/default/v1/1.webp',
					source: 'batch',
					candidateIndex: 1,
				},
				{
					cachePath: 'candidates/traveler/default/v1/dup.webp',
					source: 'batch',
					candidateIndex: 1,
				},
			],
			note: '重复索引',
		}),
	).toThrow()
	expect(latestVersion(project, workId, 'traveler', 'default')).toBe(0)
	expect(readWorkbenchState(project, workId).notes).toHaveLength(0)
	expect(readWorkbenchState(project, workId).groups).toHaveLength(0)

	// 同一组随后正常写入不受影响（事务滚干净，不留半截状态）。
	await writeCandidateFile('candidates/traveler/default/v1/1.webp')
	const version = addCandidateVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		entries: [
			{ cachePath: 'candidates/traveler/default/v1/1.webp', source: 'batch' },
		],
	})
	expect(version).toBe(1)
})

test('visual_note ids are full-length hex (no collision-prone short ids)', async () => {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style', firstChapter: false },
		{ cardId: 'traveler', kind: 'character', firstChapter: true },
	])
	await writeCandidateFile('candidates/traveler/default/v1/1.webp')
	addCandidateVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		entries: [
			{ cachePath: 'candidates/traveler/default/v1/1.webp', source: 'redraw' },
		],
		note: '改一版',
	})
	const [note] = readWorkbenchState(project, workId).notes
	expect(note.noteId).toMatch(/^[0-9a-f]{32}$/)
})

// ---- 版本历史：首批、在这张基础上改、恢复旧版 ----

test('redraw writes a new version with note and base pointer, history kept, restore moves only the current pointer', async () => {
	registerCards(project, workId, [
		{ cardId: 'style', kind: 'style', firstChapter: false },
		{ cardId: 'traveler', kind: 'character', firstChapter: true },
	])
	// 首批 3 张 batch。
	for (const index of [1, 2, 3])
		await writeCandidateFile(`candidates/traveler/default/v1/${index}.webp`)
	const first = addCandidateVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		entries: [1, 2, 3].map((index) => ({
			cachePath: `candidates/traveler/default/v1/${index}.webp`,
			source: 'batch',
		})),
	})
	expect(first).toBe(1)
	expect(latestVersion(project, workId, 'traveler', 'default')).toBe(1)

	// 画风未定稿时 redraw 被门禁拦下。
	expect(
		failCode(() =>
			prepareRedraw(project, workId, {
				cardId: 'traveler',
				costumeId: 'default',
				baseVersion: 1,
				baseCandidateIndex: 2,
				note: '发色再深一点',
				count: 2,
			}),
		),
	).toBe('visual_style_not_final')
	finalizeCard(project, workId, 'style')

	// 不存在的基底版本/候选报 invalid_config。
	expect(
		failCode(() =>
			prepareRedraw(project, workId, {
				cardId: 'traveler',
				costumeId: 'default',
				baseVersion: 9,
				baseCandidateIndex: 1,
				note: 'x',
				count: 1,
			}),
		),
	).toBe('invalid_config')

	// 「在这张基础上改」：以 v1#2 为基底重画 2 张，落盘后记为新版本。
	const base = prepareRedraw(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		baseVersion: 1,
		baseCandidateIndex: 2,
		note: '发色再深一点',
		count: 2,
	})
	expect(base.cachePath).toBe('candidates/traveler/default/v1/2.webp')
	for (const index of [1, 2])
		await writeCandidateFile(`candidates/traveler/default/v2/${index}.webp`)
	const second = addCandidateVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		entries: [1, 2].map((index) => ({
			cachePath: `candidates/traveler/default/v2/${index}.webp`,
			source: 'redraw',
		})),
		note: '发色再深一点',
		base: { version: 1, candidateIndex: 2 },
	})
	expect(second).toBe(2)

	const versions = listVersions(project, workId, 'traveler', 'default')
	expect(versions).toHaveLength(2)
	expect(versions[0]?.candidates).toHaveLength(3)
	expect(versions[1]).toMatchObject({
		version: 2,
		note: '发色再深一点',
		base: { version: 1, candidateIndex: 2 },
	})
	expect(versions[1]?.candidates[0]?.source).toBe('redraw')

	// 修改意见进了 notes 时间线。
	const state = readWorkbenchState(project, workId)
	expect(state.notes).toHaveLength(1)
	expect(state.notes[0]).toMatchObject({
		cardId: 'traveler',
		costumeId: 'default',
		note: '发色再深一点',
	})

	// 安装首批第二张为生效候选后，恢复旧版只动指针、不新增版本。
	markCurrentVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		version: 2,
		candidateIndex: 1,
	})
	// 恢复 v1#2：校验后装回，指针回到 v1。
	const restored = resolveVersionCandidate(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		version: 1,
		candidateIndex: 2,
	})
	expect(restored.cachePath).toBe('candidates/traveler/default/v1/2.webp')
	markCurrentVersion(project, workId, {
		cardId: 'traveler',
		costumeId: 'default',
		version: 1,
		candidateIndex: 2,
	})
	expect(latestVersion(project, workId, 'traveler', 'default')).toBe(2)
	const after = readWorkbenchState(project, workId)
	const group = after.groups.find(
		(item) => item.cardId === 'traveler' && item.costumeId === 'default',
	)
	expect(group?.current).toEqual({ version: 1, candidateIndex: 2 })
	expect(group?.versions).toHaveLength(2)

	// 恢复不存在的版本报 invalid_config。
	expect(
		failCode(() =>
			resolveVersionCandidate(project, workId, {
				cardId: 'traveler',
				costumeId: 'default',
				version: 7,
				candidateIndex: 1,
			}),
		),
	).toBe('invalid_config')
})

// ---- 契约形状：快照 schema 与新命令 ----

test('workbench snapshot validates against productionSnapshotSchema and old visual fields are gone', () => {
	const validate = compile(productionSnapshotSchema)
	const snapshot = {
		workId,
		phase: 'producing',
		status: 'producing',
		chapters: [],
		visual: {
			cards: [
				{
					cardId: 'style',
					kind: 'style',
					status: 'final',
					firstChapter: false,
					finalizedAt: 1,
				},
				{
					cardId: 'traveler',
					kind: 'character',
					status: 'draft',
					firstChapter: true,
				},
			],
			gates: { styleFinal: true, firstChapterReady: false },
			style: {
				sourceKind: 'illustration',
				sourceLabel: '封面 + 3 张彩页',
				reason: '没有指定画风，用原作彩色插图',
			},
			groups: [
				{
					cardId: 'traveler',
					costumeId: 'default',
					costumeName: '便服',
					characterName: '旅人',
					versions: [
						{
							version: 1,
							createdAt: 1,
							candidates: [
								{
									candidateIndex: 1,
									cachePath: 'cache/v1-1.webp',
									source: 'batch',
								},
							],
						},
						{
							version: 2,
							createdAt: 2,
							note: '发色再深一点',
							base: { version: 1, candidateIndex: 1 },
							candidates: [
								{
									candidateIndex: 1,
									cachePath: 'cache/v2-1.webp',
									source: 'redraw',
								},
							],
						},
					],
					current: { version: 2, candidateIndex: 1 },
				},
				// 整批失败的组（task06-d）：没有任何版本行也要出组——
				// versions 空数组 + failed 计数是界面重试入口的数据源。
				{
					cardId: 'traveler',
					costumeId: 'formal',
					costumeName: '礼服',
					characterName: '旅人',
					versions: [],
					autoRetryGivenUp: {
						reason: 'unsupported' as const,
						message: '透明底能力不支持',
					},
					failed: 3,
				},
			],
			notes: [
				{
					noteId: 'n1',
					cardId: 'traveler',
					costumeId: 'default',
					note: '发色再深一点',
					createdAt: 2,
				},
			],
			mainVisual: { cachePath: 'cache/main-visual.webp', createdAt: 3 },
		},
		spend: {
			inputTokens: 0,
			outputTokens: 0,
			images: 0,
			referenceCostUsd: null,
		},
	}
	const result = validate.validate(snapshot)
	expect(result.ok).toBe(true)
	// 旧确认点 1 的字段形状不再合法（minItems 3 的 mainVisuals 已删除）。
	const legacy = validate.validate({
		...snapshot,
		visual: {
			mainVisuals: [
				{ id: 'a', cachePath: 'x' },
				{ id: 'b', cachePath: 'y' },
				{ id: 'c', cachePath: 'z' },
			],
			characters: [],
			supplemental: [],
		},
	})
	expect(legacy.ok).toBe(false)
	// autoRetryGivenUp 只接受永久性失败原因（unsupported / content_policy）。
	const invalidGivenUp = validate.validate({
		...snapshot,
		visual: {
			...snapshot.visual,
			groups: [
				{
					cardId: 'traveler',
					costumeId: 'formal',
					versions: [],
					failed: 3,
					autoRetryGivenUp: {
						reason: 'network',
						message: 'timeout',
					},
				},
			],
		},
	})
	expect(invalidGivenUp.ok).toBe(false)
})

test('contract registers the four workbench commands and drops the confirm-point commands', () => {
	for (const name of [
		'production.finalizeCard',
		'production.reopenCard',
		'production.redrawCandidates',
		'production.restoreVersion',
	])
		expect(commands).toHaveProperty(name)
	expect(commands).not.toHaveProperty('production.confirmVisual')
	expect(commands).not.toHaveProperty('production.regenerateCandidates')

	// redrawCandidates 的输入校验：count 1–4；note 在契约层可空——
	// 空组重试（W2-04：首批整组失败/崩溃后没有任何候选版本）没有修改
	// 意见可写，后端按首批语义起批并代写默认意见；组已有版本时空 note
	// 仍被 prepareRedraw 的运行期门禁 invalid_config 拦下（非 schema 层）。
	const redraw = compile(commands['production.redrawCandidates'].input)
	expect(
		redraw.check({
			workId,
			cardId: 'traveler',
			costumeId: 'default',
			baseVersion: 1,
			baseCandidateIndex: 2,
			note: '发色再深一点',
			count: 2,
		}),
	).toBe(true)
	expect(
		redraw.check({
			workId,
			cardId: 'traveler',
			costumeId: 'default',
			baseVersion: 1,
			baseCandidateIndex: 2,
			note: '',
			count: 2,
		}),
	).toBe(true)
	expect(
		redraw.check({
			workId,
			cardId: 'traveler',
			costumeId: 'default',
			baseVersion: 1,
			baseCandidateIndex: 2,
			note: 'x',
			count: 5,
		}),
	).toBe(false)

	// finalizeCard 的 costumeId 可缺省（画风卡）。
	const finalize = compile(commands['production.finalizeCard'].input)
	expect(
		finalize.check({
			workId,
			cardId: 'style',
		}),
	).toBe(true)
})

// ---- Agent 改卡片走设定修改提议 ----

test('agent edit of a character card figure becomes a pending proposal and is not applied until accepted', async () => {
	// 画布：seed 里 traveler 已确认。准备阶段给它注册工作台卡并挂上 figure。
	const before = await readBible(project)
	const traveler = before.character.find(
		(entry) => entry.id === 'traveler' && !entry.conflict,
	)
	expect(traveler).toBeDefined()
	const actions = projectProposals(project, workId)
	const signal = new AbortController().signal

	// Agent 在工作台语境下提议改人物标签（figure）：走 propose_bible_change
	// 同一条整条目更新路径。
	if (!traveler) throw new Error('seed 缺少 traveler 条目')
	const updated = {
		...traveler,
		// 整条目更新：required 字段在 spread 里，这里显式补足类型窄化不掉的。
		id: traveler.id,
		name: traveler.name,
		status: traveler.status,
		aliases: traveler.aliases ?? [],
		figure: { gender: 'female' as const, age: 'teen' as const },
		appearance: {
			description: '银色长发，紫瞳。',
			anchorFeatures: ['紫瞳', '白色花饰'],
		},
	}
	const prepared = await actions.prepare(
		{
			kind: 'bible',
			volumeId: ref.volumeId,
			changes: [{ kind: 'character', op: 'update', entry: updated }],
			reason: '按插图补齐人物标签与外形',
		},
		signal,
	)
	expect(prepared.payload).toMatchObject({
		kind: 'bible',
		expectedRevision: bibleRevision(before),
	})

	// 提议只登记、不落设定集：readBible 原样。
	expect(await readBible(project)).toEqual(before)

	// 记录为待处置提议。与 Agent 工具路径（ChatStore.recordProposal）一致：
	// 对话提议不带来源快照，actionability 退回 expectedRevision 比对。
	const store = new ChatStore(project.database, workId)
	project.database
		.prepare(
			`INSERT INTO proposal (proposal_id, work_id, kind, prompt, payload, created_at)
			VALUES (?, ?, ?, ?, ?, ?)`,
		)
		.run(
			'visual-card-edit',
			workId,
			prepared.payload.kind,
			prepared.prompt,
			JSON.stringify({
				chapterIds: prepared.chapterIds,
				payload: prepared.payload,
			}),
			Date.now(),
		)
	const { proposal } = store.proposal('visual-card-edit')
	expect(proposal.status).toBe('pending')
	expect(await readBible(project)).toEqual(before)

	// 创作者确认后生效：figure 与外貌落进设定集。
	const applied = await applyBibleProposal(project, proposal, (db) =>
		approvePending(db, proposal),
	)
	expect(applied.status).toBe('applied')
	const after = await readBible(project)
	const edited = after.character.find(
		(entry) => entry.id === 'traveler' && !entry.conflict,
	)
	expect(edited?.figure).toEqual({ gender: 'female', age: 'teen' })
	expect(edited?.appearance?.anchorFeatures).toEqual(['紫瞳', '白色花饰'])
})

test('agent edit of the style card text goes through the same bible proposal path', async () => {
	// 种一张画风卡（series 层 style.json），Agent 改它的描述。
	await project.write(projectFiles.style({ level: 'series' }), {
		formatVersion,
		entries: [
			{
				id: 'style',
				status: 'confirmed',
				description: '低对比，粉彩，皮肤白皙。',
			},
		],
	})
	const before = await readBible(project)
	const style = before.style[0]
	expect(style).toBeDefined()
	const actions = projectProposals(project, workId)
	const signal = new AbortController().signal
	const updated = {
		...style,
		description: '线条干净，暗部够深，颜色饱满。',
	}
	const prepared = await actions.prepare(
		{
			kind: 'bible',
			volumeId: ref.volumeId,
			changes: [{ kind: 'style', op: 'update', entry: updated }],
			reason: '去掉发灰的写法',
		},
		signal,
	)
	expect(prepared.payload).toMatchObject({
		kind: 'bible',
		expectedRevision: bibleRevision(before),
	})
	// 未确认前设定集原样——Agent 改卡片不直接写。
	expect(await readBible(project)).toEqual(before)

	const store = new ChatStore(project.database, workId)
	project.database
		.prepare(
			`INSERT INTO proposal (proposal_id, work_id, kind, prompt, payload, created_at)
			VALUES (?, ?, ?, ?, ?, ?)`,
		)
		.run(
			'visual-style-edit',
			workId,
			prepared.payload.kind,
			prepared.prompt,
			JSON.stringify({
				chapterIds: prepared.chapterIds,
				payload: prepared.payload,
			}),
			Date.now(),
		)
	const { proposal } = store.proposal('visual-style-edit')
	const applied = await applyBibleProposal(project, proposal, (db) =>
		approvePending(db, proposal),
	)
	expect(applied.status).toBe('applied')
	const after = await readBible(project)
	expect(after.style[0]?.description).toBe('线条干净，暗部够深，颜色饱满。')
})

// ---- W7：confirmFirstChapter 关时第一章发布后连续制作 ----

test('W7: with confirmFirstChapter off, first chapter publishes and later chapters keep producing without a pending-confirm state', async () => {
	const worker = new ScriptedWorker({
		ch1: [],
		ch2: [],
	})
	const scheduler = new ChapterScheduler(project.database, worker, {
		confirmFirstChapter: () => false,
	})
	try {
		scheduler.start(workId, ['ch1', 'ch2'])
		scheduler.confirmVisual(workId)
		await scheduler.idle()
		const snapshot = scheduler.snapshot(workId)
		// 第一章已发布，没有进入待确认；第二章也已制作完成。
		expect(snapshot.chapters).toEqual([
			{ chapterId: 'ch1', status: 'published', priority: true },
			{ chapterId: 'ch2', status: 'published', priority: false },
		])
		expect(snapshot.phase).not.toBe('confirm-first')
		expect(snapshot.status).not.toBe('confirm')
		expect(worker.calls).toContain('write:ch2')
	} finally {
		scheduler.dispose()
	}
})

test('W7 control: with confirmFirstChapter on (default), first chapter publish parks the work at confirm-first', async () => {
	const worker = new ScriptedWorker({ ch1: [], ch2: [] })
	const scheduler = new ChapterScheduler(project.database, worker, {
		confirmFirstChapter: () => true,
	})
	try {
		scheduler.start(workId, ['ch1', 'ch2'])
		scheduler.confirmVisual(workId)
		await scheduler.idle()
		const snapshot = scheduler.snapshot(workId)
		expect(snapshot.phase).toBe('confirm-first')
		expect(snapshot.chapters[0]?.status).toBe('published')
		expect(worker.calls).not.toContain('write:ch2')
	} finally {
		scheduler.dispose()
	}
})

test('W7 control: the scheduler default (no confirmFirstChapter reader) also parks at confirm-first', async () => {
	const worker = new ScriptedWorker({ ch1: [], ch2: [] })
	const scheduler = new ChapterScheduler(project.database, worker, {})
	try {
		scheduler.start(workId, ['ch1', 'ch2'])
		scheduler.confirmVisual(workId)
		await scheduler.idle()
		expect(scheduler.snapshot(workId).phase).toBe('confirm-first')
		expect(worker.calls).not.toContain('write:ch2')
	} finally {
		scheduler.dispose()
	}
})
