import { join } from 'node:path'
import { expect, it } from 'vitest'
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
const edit = (title: string) => (raw: string) =>
	kernelSse('edit_scene', {
		chapterId,
		sceneId: raw.match(/--- 场景 ([0-9a-f]{8})/u)?.[1],
		mode: 'replace_scene',
		script: draft(title),
	})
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
	'二审退回后落笔连续中断，重开继续：%s',
	async (mode) => {
		const root = await tempdir('review-interrupt-')
		const p = await makeProject(join(root, 'project'), workId, 1)
		const changed = mode === '审稿规则变更'
		const replies = [
			textSse('已核对目录。'),
			textSse('初稿笔记。'),
			textSse(draft('初稿')),
			revise('改成第二稿。'),
			edit('第二稿'),
			textSse('已改成第二稿。'),
			revise(guidance),
			...Array.from(
				{ length: 3 },
				() => () => new Response('离线中断', { status: 503 }),
			),
			...(changed ? [] : [edit('雨夜'), textSse('场名已改。')]),
			kernelSse('review_submit', {
				chapterId,
				verdict: 'pass',
				summary: '已核实本章。',
				issues: [],
			}),
		]
		const h = crewHarness(root, 'record', new Map([[workId, p]]), {
			offlineTurn: (_n, raw) => {
				const next = replies.shift()
				return typeof next === 'function' ? next(raw) : next
			},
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
			expect(before.state).toBe('needs_attention')
			expect(before.resumeRefs.some((ref) => ref.resultUnknown)).toBe(false)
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
			await h.call('crew.resume', { workId })
			const [after] = (await h.idle()).entries
			const resumed = h.requests
				.slice(offset)
				.map((s) => kernelRequest(JSON.parse(s)))
			if (!changed) {
				const write = resumed.shift()
				expect(write?.tools).toContain('edit_scene')
				resumed.shift()
				expect(write?.text).toContain(guidance)
				expect(write?.text).toContain('scene 第二稿')
			} else {
				expect(resumed[0].text).toContain('不因场名退回。')
				expect(resumed[0].text).not.toContain(guidance)
			}
			expect(resumed).toHaveLength(1)
			expect(resumed[0].tools).toContain('review_submit')
			expect(resumed[0].text).toContain(changed ? 'scene 第二稿' : 'scene 雨夜')
			expect(after.state, after.reason).toBe('done')
			expect((await script()).chapterRecord?.published).toBe(true)
		} finally {
			await h.shutdown()
			p.close()
		}
	},
)
