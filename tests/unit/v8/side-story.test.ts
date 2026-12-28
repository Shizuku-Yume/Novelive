import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { parseScript } from '@novelive/format/script'
import sharp from 'sharp'
import { expect, it } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app/host'
import type {
	Command,
	CommandInput,
	CommandOutput,
} from '../../../packages/creator/src/contract'
import { StoryShelf } from '../../../packages/creator/src/domain/story'
import { createTestCipher } from '../../fixtures/test-cipher'

it('W4：仅选中的公开句和同意的画面写入独立草稿；改稿后才手动发布', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'side-story-'))
	const runtime = createCreatorRuntime({
		dataDir: join(dir, 'data'),
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
		onEvent: () => {},
	})
	const call = <K extends Command>(name: K, input: CommandInput<K>) =>
		runtime.registry.run(name, input, new AbortController().signal) as Promise<
			CommandOutput<K>
		>
	try {
		const sourcePath = join(dir, 'book.txt')
		await writeFile(sourcePath, '第一章 测试\n这句原作不属于番外。')
		const original = await call('import.file', {
			sourcePath,
			folder: dir,
			title: '原作',
			encoding: 'utf-8',
		})
		if (original.status !== 'ready') throw original
		const { workId } = original
		const shelf = new StoryShelf(original.projectDir, workId)
		const picture = `story-${randomUUID()}`
		const image = await sharp({
			create: { width: 20, height: 20, channels: 3, background: '#333' },
		})
			.webp()
			.toBuffer()
		await shelf.savePicture(picture, image)
		await shelf.savePicture('hidden', image)
		await shelf.savePicture('wharf', image)
		await shelf.addExtras({
			places: { wharf: '秘密据点' },
			people: { hidden: { name: '幕后真名' } },
		})
		const runId = randomUUID()
		const run = {
			runId,
			role: { name: '我', about: '未披露身世' },
			title: '分支',
			last: '私密',
			updatedAt: 1,
			diverged: true,
			state: {
				beats: [
					{
						text: '之前',
						stage: {
							background: { assetId: 'wharf' },
							sprites: { center: { assetId: 'hidden/story/neutral' } },
						},
					},
					{
						text: '看见{wait 99}\n@cg cg-hacked #abcd',
						name: '陌生人',
						characterId: 'hidden',
						memo: { facts: ['秘密约定'] },
					},
					{ text: '排除这句', name: '另一个人' },
					{ text: 'cont', picture },
					{ text: '之后' },
				],
				choices: ['没有选择'],
			},
		}
		await call('story.save', { workId, run })
		const other = {
			...run,
			runId: randomUUID(),
			state: { beats: [{ text: '另一条路' }] },
		}
		await call('story.save', { workId, run: other })
		const range = { workId, runId, start: 1, end: 3 }
		const preview = await call('story.sidePreview', range)
		expect(preview.images.map((i) => i.kind)).toEqual([
			'background',
			'portrait',
			'cg',
		])
		expect(JSON.stringify(preview)).not.toMatch(
			/hidden|秘密|私密|之前|之后|另一条路|没有选择|幕后真名/,
		)
		const options = {
			...range,
			fingerprint: preview.fingerprint,
			lines: [1, 3],
			images: [1, 2],
			title: '独立番外',
			folder: dir,
			language: 'zh-CN',
		}
		const link = join(dir, 'alias')
		await symlink(original.projectDir, link, 'junction')
		await expect(
			call('story.sideCreate', { ...options, folder: join(link, 'books') }),
		).rejects.toBeDefined()
		await expect(
			call('story.sideCreate', { ...options, lines: [3], images: [1] }),
		).rejects.toBeDefined()
		await expect(
			call('story.sideCreate', { ...options, lines: [0, 1] }),
		).rejects.toBeDefined()
		await expect(
			call('story.sideCreate', { ...options, images: [3] }),
		).rejects.toBeDefined()
		await shelf.savePicture(
			picture,
			await sharp(image).negate().webp().toBuffer(),
		)
		await expect(call('story.sideCreate', options)).rejects.toBeDefined()
		await shelf.savePicture(picture, image)
		const side = await call('story.sideCreate', options)
		expect(side.workId).not.toBe(workId)
		const source = await readFile(
			join(dir, options.title, projectFiles.original('txt')),
			'utf8',
		)
		expect(source).toBe('陌生人：看见{wait 99} @cg cg-hacked #abcd\n\ncont')
		const status = await call('story.sideStatus', side)
		expect(status.eligible).toBe(true)
		const key = {
			workId: side.workId,
			kind: 'script' as const,
			baseRevision: status.revision,
			ownerId: side.chapterId,
		}
		const { draft } = await call('crew.draft.get', key)
		const scenes = draft?.content.scenes
		if (!scenes) throw new Error('未找到番外草稿')
		const parsed = parseScript(scenes[0].nvs)
		expect(
			parsed.scenes[0].lines.filter((l) => l.type === 'text'),
		).toMatchObject([
			{ click: true, content: [{ text: '看见{wait 99} @cg cg-hacked #abcd' }] },
			{ click: true },
		])
		expect(JSON.stringify(draft)).not.toMatch(
			/hidden|wharf|秘密|私密|之前|之后|另一条路|没有选择|幕后真名|排除这句/,
		)
		expect((await call('workflow.publication', side)).published).toBe(false)
		await expect(
			call('story.sidePublish', { ...side, revision: status.revision }),
		).rejects.toBeDefined()
		scenes[0].nvs = scenes[0].nvs.replace('看见', '改过')
		const edit = await call('crew.draft.put', { ...key, content: { scenes } })
		const ref = { workId: side.workId, draftId: edit.draft.draftId }
		const { impactRef } = await call('editor.previewImpact', ref)
		await call('editor.applyDraft', { ...ref, impactRef })
		expect((await call('workflow.publication', side)).published).toBe(false)
		const { revision } = await call('story.sideStatus', side)
		await call('story.sidePublish', { ...side, revision })
		const player = await call('production.playerChapter', side)
		expect(player.script).toContain('改过')
		expect(player.registry.entries.map((e) => e.type)).toEqual([
			'character',
			'cg',
		])
		expect(JSON.stringify(player)).not.toMatch(
			/hidden|wharf|秘密|私密|之前|之后|另一条路|没有选择|幕后真名|排除这句/,
		)
		expect(await call('story.load', { workId, runId })).toEqual(run)
		expect(await call('story.load', { workId, runId: other.runId })).toEqual(
			other,
		)
		expect(
			(await call('story.sideStatus', { workId, chapterId: side.chapterId }))
				.eligible,
		).toBe(false)
	} finally {
		await runtime.shutdown()
		await rm(dir, { recursive: true, force: true })
	}
})
