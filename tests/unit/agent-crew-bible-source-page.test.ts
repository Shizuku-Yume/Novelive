import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import { formatVersion, type Series } from '@novelive/format/model'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
	type CrewAppRuntime,
	type CrewCommandHandlers,
	createCrewAppRuntime,
} from '../../packages/creator/src/app'
import {
	type CommandInput,
	type CommandOutput,
	commands,
} from '../../packages/creator/src/contract'
import { DomainProject } from '../../packages/creator/src/domain/project'
import { indexImportedSource } from '../../packages/creator/src/domain/source'

const VOLUME_ID = 'v1'
const WORK_ID = '2c5944d1-f965-4db5-bfd9-ffb3863f041b'
const CHAPTER_ONE = 'ch1'
const CHAPTER_TWO = 'ch2'

const baseSeries: Series = {
	formatVersion,
	seriesId: 'bible-source-page-series',
	title: 'Bible Source Page Test Series',
	volumeIds: [VOLUME_ID],
}

const outputSchema = compile(commands['bibleAssets.sourcePage'].output)

describe('bibleAssets.sourcePage', () => {
	let scratchDir: string
	let projectRoot: string
	let cacheDir: string
	let runtime: CrewAppRuntime | undefined
	let handlers: CrewCommandHandlers

	async function seedProject() {
		const project = await DomainProject.create(projectRoot, baseSeries)
		try {
			project.store.upsertWork({
				workId: WORK_ID,
				volumeId: VOLUME_ID,
				title: 'Source Page Test Work',
			})
			project.store.upsertChapter({
				workId: WORK_ID,
				chapterId: CHAPTER_ONE,
				volumeId: VOLUME_ID,
				title: '第一章 初遇',
				seq: 1,
				status: 'pending',
				published: false,
			})
			project.store.upsertChapter({
				workId: WORK_ID,
				chapterId: CHAPTER_TWO,
				volumeId: VOLUME_ID,
				title: '第二章 追踪',
				seq: 2,
				status: 'pending',
				published: false,
			})
		} finally {
			project.close()
		}
	}

	async function withProject<T>(fn: (project: DomainProject) => T): Promise<T> {
		const project = await DomainProject.open(projectRoot)
		try {
			return fn(project)
		} finally {
			project.close()
		}
	}

	async function seedSourceParagraphs() {
		await withProject((project) => {
			indexImportedSource(project.database, [
				{
					volumeId: VOLUME_ID,
					workId: WORK_ID,
					chapters: [
						{
							chapterId: CHAPTER_ONE,
							title: '第一章 初遇',
							paragraphs: [
								{ id: 'p1', text: '月光石在夜里发出微光，照亮了狭窄的山路。' },
								{
									id: 'p2',
									text: '她沿着山路走了很久，终于看见了远处的灯火。',
								},
								{
									id: 'p3',
									text: `${'长夜漫漫，篝火旁的人们低声交谈着往事。'.repeat(12)}`,
								},
							],
						},
						{
							chapterId: CHAPTER_TWO,
							title: '第二章 追踪',
							paragraphs: [
								{ id: 'p4', text: '月光石的传说在村子里流传了许多年。' },
								{ id: 'p5', text: '他终于明白，月光石并不只是一块石头。' },
							],
						},
					],
				},
			])
		})
	}

	async function callSourcePage(
		input: CommandInput<'bibleAssets.sourcePage'>,
	): Promise<CommandOutput<'bibleAssets.sourcePage'>> {
		return handlers['bibleAssets.sourcePage'](
			input,
			new AbortController().signal,
		)
	}

	beforeEach(async () => {
		scratchDir = await mkdtemp(join(tmpdir(), 'novelive-source-page-'))
		projectRoot = join(scratchDir, 'project')
		cacheDir = join(scratchDir, 'cache')
		await mkdir(cacheDir, { recursive: true })
		await seedProject()
		runtime = createCrewAppRuntime({
			cacheDir,
			resolveProjectDir: async (workId) =>
				workId === WORK_ID ? projectRoot : null,
			publishEvent: () => {},
		})
		handlers = runtime.getHandlers()
	})

	afterEach(async () => {
		if (runtime) {
			await runtime.shutdown()
			runtime = undefined
		}
		await rm(scratchDir, { recursive: true, force: true })
	})

	test('empty query paginates paragraphs in chapter order with cursors', async () => {
		await seedSourceParagraphs()

		const first = await callSourcePage({
			workId: WORK_ID,
			limit: 2,
		})
		expect(outputSchema.check(first)).toBe(true)
		expect(first.chapters).toEqual([
			{ chapterId: CHAPTER_ONE, title: '第一章 初遇', seq: 1 },
			{ chapterId: CHAPTER_TWO, title: '第二章 追踪', seq: 2 },
		])
		expect(first.items.map((item) => item.paragraphId)).toEqual(['p1', 'p2'])
		expect(first.items[0].chapterTitle).toBe('第一章 初遇')
		expect(first.nextCursor).not.toBeNull()

		const second = await callSourcePage({
			workId: WORK_ID,
			limit: 2,
			cursor: first.nextCursor ?? undefined,
		})
		expect(second.items.map((item) => item.paragraphId)).toEqual(['p3', 'p4'])
		expect(second.items[1].chapterId).toBe(CHAPTER_TWO)
		expect(second.items[1].chapterTitle).toBe('第二章 追踪')
		expect(second.nextCursor).not.toBeNull()

		const third = await callSourcePage({
			workId: WORK_ID,
			limit: 2,
			cursor: second.nextCursor ?? undefined,
		})
		expect(third.items.map((item) => item.paragraphId)).toEqual(['p5'])
		expect(third.nextCursor).toBeNull()
	})

	test('empty query trims long snippets to a 160 character excerpt', async () => {
		await seedSourceParagraphs()

		const page = await callSourcePage({
			workId: WORK_ID,
			chapterId: CHAPTER_ONE,
			limit: 3,
		})
		const long = page.items.find((item) => item.paragraphId === 'p3')
		if (!long) throw new Error('missing long paragraph item p3')
		expect(long.text.length).toBeGreaterThan(160)
		expect(long.snippet.length).toBe(161)
		expect(long.snippet.endsWith('…')).toBe(true)
		expect(long.snippet.startsWith(long.text.slice(0, 20))).toBe(true)

		const short = page.items.find((item) => item.paragraphId === 'p1')
		if (!short) throw new Error('missing short paragraph item p1')
		expect(short.snippet).toBe(short.text)
		expect(page.nextCursor).toBeNull()
	})

	test('keyword query searches with chapter filter and cursor', async () => {
		await seedSourceParagraphs()

		const filtered = await callSourcePage({
			workId: WORK_ID,
			query: '月光石',
			chapterId: CHAPTER_TWO,
			limit: 10,
		})
		expect(outputSchema.check(filtered)).toBe(true)
		expect(filtered.items.length).toBe(2)
		expect(filtered.items.every((item) => item.chapterId === CHAPTER_TWO)).toBe(
			true,
		)
		expect(filtered.items.every((item) => item.text.includes('月光石'))).toBe(
			true,
		)
		expect(filtered.items[0].snippet.length).toBeLessThanOrEqual(
			filtered.items[0].text.length + 2,
		)
		expect(filtered.nextCursor).toBeNull()

		const collected: string[] = []
		let cursor: string | undefined
		for (;;) {
			const page = await callSourcePage({
				workId: WORK_ID,
				query: '月光石',
				limit: 1,
				...(cursor ? { cursor } : {}),
			})
			expect(page.items.length).toBe(1)
			collected.push(page.items[0].paragraphId)
			if (!page.nextCursor) break
			cursor = page.nextCursor
		}
		expect(collected.sort()).toEqual(['p1', 'p4', 'p5'])
	})

	test('returns empty page without throwing when no source index exists', async () => {
		const page = await callSourcePage({ workId: WORK_ID })
		expect(outputSchema.check(page)).toBe(true)
		expect(page.items).toEqual([])
		expect(page.nextCursor).toBeNull()
		expect(page.chapters.length).toBe(2)

		const queried = await callSourcePage({
			workId: WORK_ID,
			query: '月光石',
		})
		expect(queried.items).toEqual([])
		expect(queried.nextCursor).toBeNull()
	})
})
