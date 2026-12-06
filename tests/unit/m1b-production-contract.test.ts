import { compile } from '@earendil-works/pi-schema'
import { matchPath } from 'react-router-dom'
import { expect, test } from 'vitest'
import {
	commands,
	productionQueueEvent,
	productionSnapshotEventSchema,
} from '../../packages/creator/src/contract'
import { productionChapterSchema } from '../../packages/creator/src/contract/production'
import {
	imageJobResultSchema,
	imageQueueItemSchema,
} from '../../packages/format/src/model'
import {
	productionRoutes,
	workRoute,
} from '../../packages/ui/src/routes/production'

const workId = '12345678-0000-4000-8000-000000000001'
const first = {
	chapterId: 'ch1',
	status: 'published',
	priority: true,
	issue: { kind: 'placeholder', count: 2 },
}
const waiting = { chapterId: 'ch2', status: 'waiting', priority: false }
// COST-1: the snapshot carries the whole-work cumulative spend — the fixtures
// below share one zero row; everything they assert is orthogonal to spend.
const noSpend = {
	inputTokens: 0,
	outputTokens: 0,
	images: 0,
	referenceCostUsd: null,
}

test('queue commands validate empty state, paused reasons and queued-only move directions', () => {
	const queue = { active: null, queued: [], inactive: [] }
	expect(compile(commands['production.getQueue'].output).check(queue)).toBe(
		true,
	)
	expect(
		productionQueueEvent.check({ type: 'production.queue', payload: queue }),
	).toBe(true)
	expect(
		productionQueueEvent.check({ type: 'production.queue', payload: {} }),
	).toBe(false)
	const input = compile(commands['production.moveQueueWork'].input)
	expect(input.check({ workId, direction: -1 })).toBe(true)
	expect(input.check({ workId, direction: 1 })).toBe(true)
	expect(input.check({ workId, direction: 0 })).toBe(false)
	expect(input.check({ workId: 'invalid', direction: 1 })).toBe(false)
})

test('the first chapter is published while the work awaits confirmation', () => {
	const snapshot = {
		workId,
		phase: 'confirm-first',
		status: 'confirm',
		chapters: [first, waiting],
		visual: null,
		spend: noSpend,
	}
	const { output } = commands['production.get']
	expect(compile(output).check(snapshot)).toBe(true)
	expect(compile(output).check({ ...snapshot, phase: 'published' })).toBe(false)
	expect(
		compile(productionSnapshotEventSchema).check({
			type: 'production.snapshot',
			payload: snapshot,
		}),
	).toBe(true)
	const chapter = compile(productionChapterSchema)
	expect(chapter.check({ ...first, status: 'needs_attention' })).toBe(false)
	expect(chapter.check({ ...first, status: 'producing' })).toBe(false)
	expect(chapter.check({ ...first, status: 'producing', step: 'draw' })).toBe(
		true,
	)
})

test('visual workbench snapshot carries cards, gates and version groups; confirm-point commands are gone', () => {
	expect(commands).not.toHaveProperty('production.confirmVisual')
	expect(commands).not.toHaveProperty('production.regenerateCandidates')
	const { output } = commands['production.get']
	const visual = {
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
			reason: '没有指定画风，用原作彩色插图',
		},
		groups: [
			{
				cardId: 'traveler',
				costumeId: 'default',
				versions: [
					{
						version: 1,
						createdAt: 1,
						candidates: [
							{
								candidateIndex: 1,
								cachePath: 'visual/v1-1.webp',
								source: 'batch',
							},
						],
					},
				],
				current: { version: 1, candidateIndex: 1 },
			},
		],
		notes: [],
	}
	const snapshot = {
		workId,
		phase: 'producing',
		status: 'producing',
		chapters: [waiting],
		spend: noSpend,
		visual,
	}
	expect(compile(output).check(snapshot)).toBe(true)
	// 卡状态枚举：draft/final 之外不合法。
	expect(
		compile(output).check({
			...snapshot,
			visual: {
				...visual,
				cards: [{ ...visual.cards[0], status: 'confirmed' }],
			},
		}),
	).toBe(false)
	// 候选版本至少一张。
	expect(
		compile(output).check({
			...snapshot,
			visual: {
				...visual,
				groups: [
					{
						...visual.groups[0],
						versions: [{ version: 1, createdAt: 1, candidates: [] }],
					},
				],
			},
		}),
	).toBe(false)
	// 新命令的输入校验：finalize 幂等定稿、redraw 带修改意见与张数上限。
	const finalize = compile(commands['production.finalizeCard'].input)
	expect(finalize.check({ workId, cardId: 'style' })).toBe(true)
	const redraw = compile(commands['production.redrawCandidates'].input)
	expect(
		redraw.check({
			workId,
			cardId: 'traveler',
			costumeId: 'default',
			baseVersion: 1,
			baseCandidateIndex: 1,
			note: '发色再深一点',
			count: 4,
		}),
	).toBe(true)
	expect(
		redraw.check({
			workId,
			cardId: 'traveler',
			costumeId: 'default',
			baseVersion: 1,
			baseCandidateIndex: 1,
			note: '发色再深一点',
			count: 5,
		}),
	).toBe(false)
})

test('character reference commands validate slots, crop ids and output shapes', () => {
	// 任务 08 加接线：换一张/删除/上传三条命令 + 裁图列表。
	const list = compile(commands['production.listCharacterCrops'].input)
	expect(list.check({ workId })).toBe(true)
	expect(list.check({ workId, characterId: 'traveler' })).toBe(true)
	const cropsOut = compile(commands['production.listCharacterCrops'].output)
	expect(
		cropsOut.check({
			crops: [
				{
					cropId: 'duo:traveler:full',
					characterId: 'traveler',
					characterName: '旅人',
					slot: 'full',
					illustrationId: 'duo',
					illustrationLabel: '第1卷 第2章',
					multiPerson: true,
					cachePath: 'production/abc.webp',
				},
			],
		}),
	).toBe(true)
	// 槽位枚举之外不合法。
	expect(
		cropsOut.check({
			crops: [
				{
					cropId: 'x',
					characterId: 'traveler',
					characterName: '旅人',
					slot: 'half',
					illustrationId: 'duo',
					illustrationLabel: '',
					multiPerson: false,
					cachePath: 'p.webp',
				},
			],
		}),
	).toBe(false)
	const set = compile(commands['production.setCharacterReference'].input)
	expect(
		set.check({ workId, characterId: 'traveler', slot: 'face', cropId: 'c' }),
	).toBe(true)
	expect(
		set.check({ workId, characterId: 'traveler', slot: 'half', cropId: 'c' }),
	).toBe(false)
	const remove = compile(commands['production.removeCharacterReference'].input)
	expect(remove.check({ workId, characterId: 'traveler', slot: 'full' })).toBe(
		true,
	)
	const upload = compile(commands['production.uploadCharacterReference'].input)
	expect(
		upload.check({
			workId,
			characterId: 'traveler',
			slot: 'full',
			path: '/tmp/x.png',
		}),
	).toBe(true)
	expect(
		upload.check({ workId, characterId: 'traveler', slot: 'full', path: '' }),
	).toBe(false)
	// 三条写命令的输出同为该角色的 references（bible 条目同一形状）。
	for (const name of [
		'production.setCharacterReference',
		'production.removeCharacterReference',
		'production.uploadCharacterReference',
	] as const) {
		const out = compile(commands[name].output)
		expect(
			out.check({
				references: [{ path: 'p.png', description: '全身参考（创作者上传）' }],
			}),
		).toBe(true)
		expect(out.check({ references: [{ path: 'p.png' }] })).toBe(false)
	}
})

test('immediate stop reports cancelled queue entries separately from aborted requests', () => {
	const { input, output } = commands['production.stop']
	expect(compile(input).check({ workId })).toBe(true)
	expect(compile(input).check({ workId, mode: 'after-current' })).toBe(false)
	// 逐组停止（视觉工作台造型区「停止」）：cardId+costumeId 成对合法；
	// 只给一个、或夹带其他字段都是调用方错误，schema 层拒掉。
	expect(
		compile(input).check({
			workId,
			cardId: 'traveler',
			costumeId: 'default',
		}),
	).toBe(true)
	expect(compile(input).check({ workId, cardId: 'traveler' })).toBe(false)
	expect(compile(input).check({ workId, costumeId: 'default' })).toBe(false)
	const stopped = {
		workId,
		mode: 'immediate',
		cancelledQueued: 3,
		abortedRunning: 1,
		preparationStopped: false,
	}
	expect(compile(output).check(stopped)).toBe(true)
	// The preparation flag is required: dropping it under-reports a stop that
	// interrupted hours of preparation model calls.
	expect(
		compile(output).check({ ...stopped, preparationStopped: undefined }),
	).toBe(false)
	expect(compile(output).check({ ...stopped, abortedRunning: -1 })).toBe(false)
	expect(
		compile(commands['production.retryChapter'].input).check({ workId }),
	).toBe(false)
})

test('queue requests use registry identities and derivatives name their base asset', () => {
	const queued = compile(imageQueueItemSchema)
	expect(queued.check({ kind: 'location', assetId: 'room/2f' })).toBe(true)
	expect(queued.check({ kind: 'location', assetId: '../room/2f' })).toBe(false)
	const derivative = { kind: 'expression', assetId: '7traveler/coat/smile' }
	expect(queued.check(derivative)).toBe(false)
	expect(
		queued.check({ ...derivative, baseAssetId: '7traveler/coat/calm' }),
	).toBe(true)
	const result = compile(imageJobResultSchema)
	expect(result.check({ status: 'drawn' })).toBe(true)
	expect(result.check({ status: 'placeholder', issue: '绘制失败' })).toBe(true)
	expect(result.check({ status: 'unsupported', issue: '接口不支持' })).toBe(
		true,
	)
	expect(result.check({ status: 'unsupported' })).toBe(false)
})

test('resource lookup uses a work-scoped asset ID and returns a host cache path', () => {
	const { input, output } = commands['production.resolveAsset']
	expect(compile(input).check({ workId, assetId: 'room/dusk' })).toBe(true)
	expect(compile(input).check({ workId, assetId: '../outside' })).toBe(false)
	expect(compile(output).check({ cachePath: 'work/room/dusk.webp' })).toBe(true)
	expect(compile(output).check(null)).toBe(true)
	expect(compile(output).check({ cachePath: '' })).toBe(false)
})

test('each work route yields the same work ID when mounted', () => {
	for (const route of [
		'work',
		'play',
		'production',
		'visual',
		'confirmFirst',
	] as const) {
		expect(
			matchPath(productionRoutes[route], workRoute(route, workId))?.params.id,
		).toBe(workId)
	}
	expect(productionRoutes.import).toBe('/import')
})
