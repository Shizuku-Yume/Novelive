import { join } from 'node:path'
import type { ToolResultMessage } from '@earendil-works/pi-ai'
import { emptyStage } from '@novelive/format/playback'
import { parseScript } from '@novelive/format/script'
import { expect, it } from 'vitest'
import { persistAgentMessage } from '../../../packages/creator/src/agent-runtime'
import { createAllCrewTools } from '../../../packages/creator/src/crew'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	checkPresence,
	type Narration,
	readVisiblePlan,
	type VisibleChange,
	visibleLineKeys,
} from '../../../packages/creator/src/domain/screening'
import {
	readChapterScripts,
	saveSceneScript,
} from '../../../packages/creator/src/domain/script'
import { makeProject } from '../../fixtures/crew-decisions'
import { kernelSse } from '../../fixtures/kernel-sse'
import { tempdir } from '../../fixtures/tempdir'
import { chapterId, ref, sceneId, workId } from '../../fixtures/v8-k6'
import { recorded, writerReply } from '../../fixtures/writer-runtime'

async function draft(project: DomainProject) {
	return (await readChapterScripts(project, ref)).scenes.map(
		({ sceneId, source }) => ({ sceneId, nvs: source }),
	)
}

const first = { sceneId, lineId: 'aaaa', change: '雨声渐远，院中只剩灯影。' }
const second = {
	sceneId: '87654321',
	lineId: 'aaaa',
	change: '戴帽的客人和同伴一同进门，暂不揭名。',
	entrants: ['guest', 'companion'],
}

it('审稿补交沿用同一轮，直接改写原句后不沿用改前的事实', () =>
	recorded(
		async ({ configure, start, project, requests }) => {
			await configure({ review: true })
			expect(await start()).toMatchObject({ state: 'done' })
			const reviews = requests.filter(({ body }) =>
				body.tools?.some((t) => t.function.name === 'review_submit'),
			)
			expect(reviews).toHaveLength(2)
			expect(JSON.stringify(reviews[1].body.messages.at(-1))).toContain('ffff')
			const scenes = await draft(project)
			expect(scenes[0].nvs).toContain(': 灯下，雨声渐远。 #aaaa')
			expect(
				readVisiblePlan(project, workId, chapterId, scenes).changes,
			).toEqual([])
		},
		(r) => {
			if (!r.body.tools?.some((t) => t.function.name === 'review_submit'))
				return writerReply(r)
			return kernelSse('review_submit', {
				chapterId,
				verdict: 'pass',
				summary: '补上灯下的景象。',
				visibleChanges: [
					{
						...first,
						lineId: r.body.messages.at(-1)?.role === 'tool' ? 'aaaa' : 'ffff',
						change: '庭院里只有雨。',
					},
				],
				issues: [
					{
						sceneId,
						lineId: 'aaaa',
						category: 'fidelity',
						severity: 'minor',
						description: '遗漏灯光。',
						suggestion: '补上灯光。',
						fix: { newLine: ': 灯下，雨声渐远。' },
					},
				],
			})
		},
	))

it('重开按场和原句读取审稿、分镜补交；换人或改字局部失效，新一轮可清空', async () => {
	const root = join(await tempdir('visible-review-'), 'book')
	let project = await makeProject(root, workId, 1)
	const session = (role: 'reviewer' | 'director') =>
		project.store.createSession({
			workId,
			role,
			anchorKind: 'chapter',
			anchorId: chapterId,
			title: role,
			origin: 'pipeline',
		}).sessionId
	const reviewer = session('reviewer')
	const director = session('director')
	async function review(
		visibleChanges: VisibleChange[],
		narration: Narration[] = [],
	) {
		const submit = createAllCrewTools({
			...ref,
			project,
			sessionId: reviewer,
			role: 'reviewer',
		}).find((tool) => tool.name === 'review_submit')
		if (!submit) throw new Error('审稿工具未注册。')
		const result = await submit.execute('review', {
			chapterId,
			verdict: 'pass',
			summary: '核对完毕。',
			issues: [],
			visibleChanges,
			narration,
		})
		await persistAgentMessage(project, reviewer, {
			role: 'toolResult',
			toolName: submit.name,
			toolCallId: 'review',
			content: result.content,
			isError: !!result.isError,
			details: result.details as ToolResultMessage['details'],
			timestamp: Date.now(),
		})
		return result
	}
	async function direct(
		scenes: {
			sceneId: string
			lineKeys?: Record<string, string>
			decisions?: {
				lineId: string
				mode: string
				reason?: string
				target?: string
			}[]
			offscreen?: { lineId: string; characterId: string }[]
			errorMessage?: string
		}[],
	) {
		await persistAgentMessage(project, director, {
			role: 'toolResult',
			toolName: 'art_direct',
			toolCallId: 'direct',
			content: [{ type: 'text', text: '分镜交付。' }],
			isError: false,
			details: { chapterId, scenes },
			timestamp: Date.now(),
		})
	}
	const plan = async () =>
		readVisiblePlan(project, workId, chapterId, await draft(project))
	try {
		const nvs =
			'scene 门口\nsource p0001\n\n: 客人和同伴推门进来。 #aaaa\nguest as 客人: 里面有人吗？ #bbbb\n'
		await saveSceneScript(project, {
			ref,
			sceneId: second.sceneId,
			source: nvs,
		})
		const before = await draft(project)
		const focus = {
			sceneId: second.sceneId,
			lineId: 'aaaa',
			subjects: ['guest', 'companion'],
		}
		const facts = [first, second]
		expect((await review(facts, [focus])).details).toMatchObject({ ok: true })
		for (const invalid of [
			[focus, focus],
			[{ ...focus, lineId: 'bbbb' }],
			[{ ...focus, subjects: ['invented'] }],
			[{ ...focus, unseen: ['invented'] }],
		])
			expect((await review(facts, invalid)).isError).toBe(true)
		expect((await plan()).narration).toEqual([focus])
		expect(await draft(project)).toEqual(before)
		const lineKeys = visibleLineKeys(nvs)
		const voice = { lineId: 'bbbb', characterId: 'guest' }
		const text = {
			lineId: 'aaaa',
			mode: 'text',
			reason: '声音渐弱，画面仍在灯下。',
		}
		const enter = { lineId: 'aaaa', mode: 'enter', target: 'guest' }
		await direct([
			{ sceneId, lineKeys: visibleLineKeys(before[0].nvs), decisions: [text] },
			{ sceneId: second.sceneId, errorMessage: '缺少进场安排。' },
		])
		await direct([
			{
				sceneId: second.sceneId,
				lineKeys,
				decisions: [enter],
				offscreen: [voice],
			},
			{ sceneId, errorMessage: '本场未写入。' },
		])
		// 复审没有改变交接，导演步骤会复用上次的成果。
		expect((await review(facts, [focus])).details).toMatchObject({ ok: true })
		expect((await review([first, first])).isError).toBe(true)
		project.close()
		project = await DomainProject.open(root)
		const staged = nvs.replace(': 客人', '@wait 1\n: 客人')
		await saveSceneScript(project, {
			ref,
			sceneId: second.sceneId,
			source: staged,
		})
		const reopened = await plan()
		const line = parseScript(staged).scenes[0].lines.find(
			(l) => l.type === 'text',
		)
		if (!line) throw new Error('缺少进场句。')
		expect(
			checkPresence(
				[
					{
						evidence: second,
						line,
						state: { ...emptyStage(), cg: 'cg-entrance' },
					},
				],
				{
					...reopened,
					speakerNames: { guest: '客人', companion: '同伴' },
					depicted: () => ['guest'],
				},
			),
		).toMatchObject([
			{
				kind: 'misattributed',
				characterId: 'companion',
				entrant: true,
				visibleNames: ['客人'],
			},
		])
		expect(reopened).toEqual({
			narration: [focus],
			changes: [first, second],
			decisions: [
				{ sceneId, ...text },
				{ sceneId: second.sceneId, ...enter },
			],
			offscreen: [{ sceneId: second.sceneId, ...voice }],
		})
		await saveSceneScript(project, {
			ref,
			sceneId: second.sceneId,
			source: staged.replace('guest as', 'host as'),
		})
		expect(await plan()).toMatchObject({
			changes: [first, second],
			offscreen: [],
		})
		await saveSceneScript(project, {
			ref,
			sceneId: second.sceneId,
			source: staged
				.replace('guest as', 'host as')
				.replace('推门进来', '已经离开'),
		})
		expect(await plan()).toEqual({
			narration: [],
			changes: [first],
			decisions: [{ sceneId, ...text }],
			offscreen: [],
		})
		await saveSceneScript(project, {
			ref,
			sceneId: second.sceneId,
			source: nvs,
		})
		expect((await plan()).narration).toEqual([focus])
		await review(facts)
		expect((await plan()).narration).toEqual([])
		const revised = { ...first, change: '雨停了。' }
		await review([revised, second])
		expect(await plan()).toMatchObject({
			decisions: [{ sceneId: second.sceneId, ...enter }],
			offscreen: [{ sceneId: second.sceneId, ...voice }],
		})
		await review([revised])
		expect(await plan()).toMatchObject({
			decisions: [],
			offscreen: [{ sceneId: second.sceneId, ...voice }],
		})
		await review([])
		expect((await plan()).changes).toEqual([])
	} finally {
		project.close()
	}
})
