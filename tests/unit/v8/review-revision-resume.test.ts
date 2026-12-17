import { join } from 'node:path'
import { assert, expect, it } from 'vitest'
import { readChapterScripts } from '../../../packages/creator/src/domain/script'
import {
	crewHarness,
	makeProject,
	prepareVisualResult,
} from '../../fixtures/crew-decisions'
import {
	kernelRequest,
	kernelSse,
	kernelSseTurn,
	textSse,
} from '../../fixtures/kernel-sse'
import { tempdir } from '../../fixtures/tempdir'
import { chapterId, ref, volumeId, workId } from '../../fixtures/v8-k6'

const draft = (title: string) =>
	`scene ${title}\nsource p0001-p0001\n\n: 灯下，雨声渐远。 #aaaa`
const guidance = '请把第二稿的场名改成雨夜。'
function revise(summary: string) {
	return kernelSseTurn('需要返修。', [
		{
			name: 'review_submit',
			args: { chapterId, verdict: 'revise', summary, issues: [] },
		},
		{
			name: 'review_return_to_writer',
			args: {
				chapterId,
				summary,
				requiredFixes: [{ issue: '场名', guidance: summary }],
			},
		},
	])
}

it.each(['继续返修', '审稿规则变更'])(
	'二审退回落笔失败，重开批准重试：%s',
	async (mode) => {
		const root = await tempdir('review-interrupt-')
		const p = await makeProject(join(root, 'project'), workId, 1)
		const changed = mode === '审稿规则变更'
		const replies = [
			textSse('已核对目录。'),
			textSse('初稿笔记。'),
			textSse(draft('初稿')),
			revise('改成第二稿。'),
			textSse('一审结束。'),
			textSse('首轮笔记。'),
			textSse(draft('第二稿')),
			revise(guidance),
			textSse('二审结束。'),
			textSse('二审返修笔记。'),
			new Response('离线中断', { status: 503 }),
			...(changed ? [] : [textSse(draft('雨夜'))]),
			kernelSse('script_read_chapter', { chapterId }),
			kernelSse('review_submit', {
				chapterId,
				verdict: 'pass',
				summary: '已核实本章。',
				issues: [],
			}),
			textSse('审稿完成。'),
		]
		const h = crewHarness(root, 'record', new Map([[workId, p]]), {
			offlineTurn: () => replies.shift(),
		})
		try {
			await prepareVisualResult({ project: p, workId, volumeId })
			const { steps } = await h.call('workflow.applyPreset', {
				workId,
				preset: 'full_auto',
			})
			await h.call('workflow.update', {
				workId,
				scopeKind: 'work',
				steps: steps.map(({ stepId, role, gate }) => ({
					stepId,
					role,
					gate,
					enabled: ![
						'chapter_direct',
						'chapter_paint',
						'chapter_inspect',
					].includes(stepId),
				})),
			})
			await h.call('crew.start', { workId })
			const [before] = (await h.idle()).entries
			const [point] = before.resumeRefs
			assert(point?.requestKey, JSON.stringify(before))
			const script = () => readChapterScripts(p, ref)
			expect((await script()).scenes[0].source).toContain('scene 第二稿')
			if (changed)
				await h.call('crew.rules.add', {
					workId,
					role: 'reviewer',
					text: '不因场名退回。',
				})
			await h.restart()
			const offset = h.requests.length
			await h.call('crew.request.retry', {
				workId,
				executionId: point.executionId,
				requestKey: point.requestKey,
			})
			const [after] = (await h.idle()).entries
			const resumed = h.requests
				.slice(offset)
				.map((s) => kernelRequest(JSON.parse(s)))
			if (!changed) {
				const write = resumed.shift()
				expect(write?.tools).toEqual([])
				expect(write?.text).toContain('二审返修笔记。')
				expect(write?.text).toContain(guidance)
				expect(write?.text).toContain('scene 第二稿')
			} else {
				expect(resumed[0].text).toContain('不因场名退回。')
				expect(resumed[0].text).not.toContain(guidance)
			}
			expect(resumed).toHaveLength(3)
			expect(resumed[0].tools).toContain('review_submit')
			expect(resumed[1].text).toContain(changed ? 'scene 第二稿' : 'scene 雨夜')
			expect(after.state, after.reason).toBe('done')
			expect((await script()).chapterRecord?.published).toBe(true)
		} finally {
			await h.shutdown()
			p.close()
		}
	},
)
