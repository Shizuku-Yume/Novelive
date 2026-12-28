import { join } from 'node:path'
import type { FinishTurn } from '@earendil-works/pi-agent-core'
import { projectFiles } from '@novelive/format/model'
import { assert, expect, it } from 'vitest'
import {
	alignDraftSources,
	createWriterChapterDraftHook,
	mergeDraftScenes,
	withoutReplay,
	withoutSectionMarks,
} from '../../../packages/creator/src/crew/roles/writer-flow'
import { readChapterScripts } from '../../../packages/creator/src/domain/script'
import { makeProject } from '../../fixtures/crew-decisions'
import { tempdir } from '../../fixtures/tempdir'
import { ref, workId } from '../../fixtures/v8-k6'

const ids = Array.from(
	{ length: 100 },
	(_, i) => `p${String(i + 1).padStart(4, '0')}`,
)
const scene = (from: number, to: number, text = '正文') =>
	`scene ${text}\nsource ${ids[from - 1]}-${ids[to - 1]}\n\n: ${text}\n`
const sources = (scenes: readonly string[]) =>
	scenes.map((s) => s.split('\n')[1])

it('相邻场次的段号重叠或差几段时直接对齐，不让编剧重写整章', () => {
	const aligned = alignDraftSources(
		[scene(3, 40), scene(31, 60), scene(64, 97)],
		ids,
	)
	expect(aligned?.missing).toEqual([])
	expect(sources(aligned?.scenes ?? [])).toEqual([
		'source p0001-p0030',
		'source p0031-p0063',
		'source p0064-p0100',
	])
})

it('成片漏写时只补漏掉的范围，补回后与已写的场次接上', () => {
	const first = alignDraftSources([scene(1, 30), scene(61, 100)], ids)
	expect(first?.missing).toEqual(['p0031-p0060'])
	const merged = mergeDraftScenes(first?.scenes ?? [], [scene(31, 60)], ids)
	assert(merged)
	const again = alignDraftSources(merged, ids)
	expect(again?.missing).toEqual([])
	expect(again?.scenes).toHaveLength(3)
	expect(alignDraftSources([scene(50, 60), scene(1, 49)], ids)).toBeUndefined()
})

it('出处标短了但正文写到了后面时只改标签，不要求补写重复的场', () => {
	const texts = ids.map((id, i) =>
		i % 2 ? `「这是${id}里独有的一句对白${id}」` : `${id}的旁白，写着${id}。`,
	)
	const written = `scene 交涉\nsource p0001-p0030\n\n${texts
		.slice(0, 60)
		.map((text) => `: ${text.replace(/[「」]/g, '')}`)
		.join('\n')}\n`
	const aligned = alignDraftSources([written, scene(61, 100)], ids, texts)
	expect(aligned?.missing).toEqual([])
	expect(sources(aligned?.scenes ?? [])).toEqual([
		'source p0001-p0060',
		'source p0061-p0100',
	])
})

it('开头把上一章结尾又演一遍的场丢掉，原文从头算起，不要求补写', () => {
	const old = [
		'世界正在火里走向终结。',
		'我只剩下这个容身之处了。',
		'此后她每天都在为此赎罪。',
	]
	const texts = ids.map((id) => `${id}的旁白，写着${id}。`)
	const replay = `scene 重复\nsource p0001-p0013\n\n${old.map((t) => `: ${t}`).join('\n')}\n`
	const opening = `scene 客房\nsource p0014-p0100\n\n${texts.map((t) => `: ${t}`).join('\n')}\n`
	const kept = withoutReplay(
		[replay, opening],
		old.map((t) => `: ${t} #aaaa`).join('\n'),
	)
	expect(kept).toEqual([opening])
	const aligned = alignDraftSources(kept, ids, texts)
	expect(aligned?.missing).toEqual([])
	expect(sources(aligned?.scenes ?? [])).toEqual(['source p0001-p0100'])
})

const paragraphs = [
	'风车在天亮前停转。',
	'几枚铜扣从抽屉里滚了出来。',
	'昨晚谁关了水闸？',
	'我去码头时还开着。',
	'窗沿上落着一层盐霜。',
	'远处传来一声汽笛。',
	'渡船慢慢离开岸边。',
]
const chapterIds = ids.slice(0, paragraphs.length)
const first = `scene 堤岸\nsource p0001-p0002\n\n: ${paragraphs[0]}\n: ${paragraphs[1]}`
const middle = `scene 问答\nsource p0003-p0006\n\nlin: ${paragraphs[2]}\nyu: ${paragraphs[3]}\n: ${paragraphs[4]}\n: ${paragraphs[5]}`
const last = scene(7, 7, paragraphs[6])
const turn = (text: string): Parameters<FinishTurn>[0] => ({
	message: {
		role: 'assistant',
		content: [{ type: 'text', text }],
		api: 'openai-completions',
		provider: 'custom',
		model: 'test',
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: 'stop',
		timestamp: 0,
	},
	toolResults: [],
	context: { messages: [] },
	newMessages: [],
})

it.each([false, true])(
	'先核对提前写入前场的原文；补场改了说话人也不能重演，断线恢复：%s',
	async (resume) => {
		using project = await makeProject(
			join(await tempdir('nl-overlap-'), 'book'),
			workId,
			1,
		)
		const path = projectFiles.chapter(ref)
		await project.write(path, {
			...(await project.read(path)),
			paragraphIds: chapterIds,
		})
		const original = await readChapterScripts(project, ref)
		const fixes: string[] = []
		let rebuilding = false
		const open = () =>
			createWriterChapterDraftHook({
				project,
				ref,
				paragraphIds: chapterIds,
				paragraphTexts: paragraphs,
				knownCharacterIds: new Set(['lin', 'yu']),
				rebuilding: () => rebuilding,
				onSteerFix: (prompt) => fixes.push(prompt),
			})
		const drift = `${first}\nlin: ${paragraphs[2]}\nyu: ${paragraphs[3]}\n: ${paragraphs[4]}`
		const draft = turn(
			`${drift}\n${scene(3, 6).replace(': 正文', 'unknown: 船要开了。')}\n${last}`,
		)
		const repeated = turn(
			middle
				.replace('lin:', 'yu:')
				.replace(`yu: ${paragraphs[3]}`, `lin: ${paragraphs[3]}`)
				.replace('盐霜', '薄霜'),
		)
		let finish = open()
		expect(await finish(draft)).toMatchObject({ action: 'continue' })
		expect(fixes[0]).toContain('第 1 场已写到第 2 场')
		expect(fixes[0]).toContain('source p0001-p0006')
		expect(fixes[0]).not.toContain('p0007')
		if (resume) {
			finish = open()
			rebuilding = true
			await finish(draft)
			rebuilding = false
		}
		expect(await finish(repeated)).toMatchObject({ action: 'continue' })
		expect(fixes[1]).toContain('分界和说话人')
		expect((await readChapterScripts(project, ref)).scenes).toEqual(
			original.scenes,
		)
		expect(await finish(turn(`${first}\n${middle}`))).toMatchObject({
			action: 'end',
		})
		const saved = await readChapterScripts(project, ref)
		expect(
			saved.scenes.map((s) => s.source.replace(/ #[a-f0-9]{4}$/gm, '').trim()),
		).toEqual([first, middle, last.trim()])
		await finish(turn(`${first}\n${middle}\n${last}`))
		expect((await project.read(path)).sceneIds).toEqual(saved.chapter.sceneIds)
	},
)

it.each([false, true])(
	'重演被退回后只移动 source 分界仍不能交付，断线恢复：%s',
	async (resume) => {
		using project = await makeProject(
			join(await tempdir('nl-relabel-'), 'book'),
			workId,
			1,
		)
		const original = await readChapterScripts(project, ref)
		const fixes: string[] = []
		let rebuilding = false
		const open = () =>
			createWriterChapterDraftHook({
				project,
				ref,
				paragraphIds: chapterIds,
				paragraphTexts: paragraphs,
				rebuilding: () => rebuilding,
				onSteerFix: (issue) => fixes.push(issue),
			})
		const overlap = `${first}\n${middle.split('\n').slice(3, 6).join('\n')}\n${middle}`
		const draft = turn(`${overlap}\n${last}`)
		let finish = open()
		expect(await finish(draft)).toMatchObject({ action: 'continue' })
		if (resume) {
			finish = open()
			rebuilding = true
			await finish(draft)
			rebuilding = false
		}
		const relabeled = overlap
			.replace('p0001-p0002', 'p0001-p0005')
			.replace('p0003-p0006', 'p0006-p0006')
		expect(await finish(turn(relabeled))).toMatchObject({ action: 'continue' })
		expect(fixes[1]).toContain('重复演出了原文 p0003-p0005')
		expect((await readChapterScripts(project, ref)).scenes).toEqual(
			original.scenes,
		)
	},
)

it.each([false, true])(
	'两句有意引用须说明理由；保留原句、说话人和确认，断线恢复：%s',
	async (resume) => {
		using project = await makeProject(
			join(await tempdir('nl-quote-'), 'book'),
			workId,
			1,
		)
		const path = projectFiles.chapter(ref)
		await project.write(path, {
			...(await project.read(path)),
			paragraphIds: chapterIds,
		})
		const fixes: string[] = []
		let rebuilding = false
		const open = () =>
			createWriterChapterDraftHook({
				project,
				ref,
				paragraphIds: chapterIds,
				paragraphTexts: paragraphs,
				knownCharacterIds: new Set(['lin', 'yu']),
				rebuilding: () => rebuilding,
				onSteerFix: (issue) => fixes.push(issue),
			})
		const quoted = `${first}\n${middle.split('\n').slice(3, 5).join('\n')}`
		const raw = `${quoted}\n${middle}\n${last.replace(': ', 'unknown: ')}`
		const instruction = '确认复现 1/2 p0003-p0004：'
		const confirmed = turn(
			`${instruction}先播放录音，下一场再演录音中的对话。\n${quoted}\n${middle}`,
		)
		let finish = open()
		expect(await finish(turn(raw))).toMatchObject({ action: 'continue' })
		expect(fixes[0]).toContain(instruction)
		expect(
			await finish(turn(`${instruction}\n${quoted}\n${middle}`)),
		).toMatchObject({ action: 'continue' })
		expect(fixes[1]).toContain(instruction)
		expect(await finish(confirmed)).toMatchObject({ action: 'continue' })
		expect(fixes[2]).not.toContain(instruction)
		if (resume) {
			finish = open()
			rebuilding = true
			await finish(turn(raw))
			await finish(confirmed)
			rebuilding = false
		}
		expect(await finish(turn(last))).toMatchObject({ action: 'end' })
		const saved = await readChapterScripts(project, ref)
		expect(
			saved.scenes.map((s) => s.source.replace(/ #[a-f0-9]{4}$/gm, '').trim()),
		).toEqual([quoted, middle, last.trim()])
	},
)

it('断线重开时，旧版要求补写的段落其实已写，不能让过期补交覆盖或重复前场', async () => {
	using project = await makeProject(
		join(await tempdir('nl-old-repair-'), 'book'),
		workId,
		1,
	)
	const path = projectFiles.chapter(ref)
	await project.write(path, {
		...(await project.read(path)),
		paragraphIds: chapterIds,
	})
	const original = await readChapterScripts(project, ref)
	let rebuilding = true
	const fixes: string[] = []
	const finish = createWriterChapterDraftHook({
		project,
		ref,
		paragraphIds: chapterIds,
		paragraphTexts: paragraphs,
		rebuilding: () => rebuilding,
		onSteerFix: (issue) => fixes.push(issue),
	})
	const written = `${first}\n${middle.split('\n').slice(3).join('\n')}`
	await finish(turn(`${written}\n${last}`))
	rebuilding = false
	expect(await finish(turn(middle))).toMatchObject({ action: 'continue' })
	expect(fixes[0]).toContain('只覆盖了已保留场次的一部分')
	expect((await readChapterScripts(project, ref)).scenes).toEqual(
		original.scenes,
	)
	await finish(turn(`${first}\n${middle}`))
	const saved = await readChapterScripts(project, ref)
	expect(
		saved.scenes.map((s) => s.source.replace(/ #[a-f0-9]{4}$/gm, '').trim()),
	).toEqual([first, middle, last.trim()])
})

it('旧段号补交不能覆盖已对齐的整场；完整分场重交仍可替换', () => {
	const held = [scene(1, 6, '手改保留'), last]
	expect(mergeDraftScenes(held, [middle], chapterIds)).toBeUndefined()
	expect(mergeDraftScenes(held, [first, middle], chapterIds)).toEqual([
		first,
		middle,
		last,
	])
})

it('跨过短场的重演与出处缺口一起核对，不另索要已写的段落', async () => {
	using project = await makeProject(
		join(await tempdir('nl-boundary-'), 'book'),
		workId,
		1,
	)
	const prompts: string[] = []
	const finish = createWriterChapterDraftHook({
		project,
		ref,
		paragraphIds: chapterIds,
		paragraphTexts: paragraphs,
		onSteerFix: (issue) => prompts.push(issue),
	})
	const replay = `${first}\n: ${paragraphs[3]}\n: ${paragraphs[4]}\n: ${paragraphs[5]}`
	const later = `scene 候船\nsource p0005-p0006\n\n: ${paragraphs[4]}\n: ${paragraphs[5]}`
	await finish(
		turn(`${replay}\n${scene(3, 3, paragraphs[2])}\n${later}\n${last}`),
	)
	expect(prompts[0]).toContain('第 1–3 场｜source p0001-p0006')
	expect(prompts[0]).toContain('出处未覆盖原文 p0004-p0004')
	expect(prompts[0]).not.toContain('核对原文 p0004-p0004，交回')
})

it('原文复沓、引用和后场回忆前场的不同视角保留原句和说话人', async () => {
	using project = await makeProject(
		join(await tempdir('nl-refrain-'), 'book'),
		workId,
		1,
	)
	const raw = `${first}\n: ${paragraphs[6]}\n${middle}\n${last.trim()}\nyu: ${paragraphs[2]}\nlin: ${paragraphs[3]}\n: ${paragraphs[4]}\n: ${paragraphs[5]}`
	const previews: string[] = []
	const finish = createWriterChapterDraftHook({
		project,
		ref,
		paragraphIds: chapterIds,
		paragraphTexts: paragraphs,
		trial: true,
		excerpt: true,
		onSteerFix: (issue) => {
			throw new Error(issue)
		},
		onPreview: (result) => {
			expect(result.validation.issues).toEqual([])
			previews.push(result.afterText)
		},
	})
	await finish(
		turn(`确认复现 2/3 p0003-p0006：后场从听者视角回想刚才的问答。\n${raw}`),
	)
	expect(previews[0].trim().replace(/\n\nscene/g, '\nscene')).toBe(raw)
	const refrain = middle.split('\n').slice(3, 5).join('\n')
	const repeated = `${first}\n${refrain}\n${middle}\n${last}`
	const withChorus = createWriterChapterDraftHook({
		project,
		ref,
		paragraphIds: chapterIds,
		paragraphTexts: [paragraphs[2], paragraphs[3], ...paragraphs.slice(2)],
		trial: true,
		excerpt: true,
		onSteerFix: (issue) => {
			throw new Error(issue)
		},
		onPreview: (result) => {
			expect(result.validation.issues).toEqual([])
			previews.push(result.afterText)
		},
	})
	await withChorus(turn(repeated))
	expect(previews[1].split(refrain)).toHaveLength(3)
})

it('小节号和分隔花纹不当旁白，带说话人的数字和正文留下', () => {
	const head = 'scene 清晨\nsource p0001-p0009\n\n'
	expect(
		withoutSectionMarks(
			`${head}: 1\n: 昴醒了。\n: ◇ ◇ ◇\nsubaru: 3\n: 12 点的钟响了。\n: ２`,
		),
	).toBe(`${head}: 昴醒了。\nsubaru: 3\n: 12 点的钟响了。\n`)
})
