import { once } from 'node:events'
import { createServer } from 'node:http'
import { text as readText } from 'node:stream/consumers'
import { expect, type Page } from '@playwright/test'
import sharp from 'sharp'
import { picture } from './pictures'
import { callCreator } from './project'
import { configureCrew, localCrew } from './studio'

export async function hotPlayback(
	page: Page,
	workId: string,
	shot: (name: string) => Promise<void>,
) {
	const at = { workId, chapterId: 'ch0001' }
	const player = () => callCreator(page, 'production.playerChapter', at)
	const stage = page.locator('.nl-player-stage')
	const dialogue = stage.locator('.nl-text-display')
	const button = (name: string) =>
		page.getByRole('button', { name, exact: true })
	const text1 = '夜色沉沉，细雨敲打着旧校舍的玻璃窗。'
	const text2 = '你终于来了。'
	const editedText = '听，雨停在了钟响之前。'
	const neutral = 'alice/casual/neutral'

	await expect(dialogue).toContainText(text1)
	await expect(stage.locator('.nl-player-text')).toHaveAttribute(
		'data-text-finished',
		'true',
	)
	await page.keyboard.press('PageDown')
	await expect(dialogue).toContainText(text2)
	const take = () =>
		page.evaluate(async (id) => {
			const data = await window.novelive.host.progress?.load(id)
			return data?.saves.find((entry) => entry.slot.kind === 'quick')?.snapshot
		}, workId)
	await button('快存').click()
	await expect
		.poll(async () => (await take())?.stage.sprites.center?.assetId)
		.toBe(neutral)
	const publication = await player()
	const paths = new Set<string>()
	const captureRequest = (request: { url(): string }) =>
		paths.add(decodeURIComponent(request.url()))
	page.on('request', captureRequest)
	const crew = await localCrew(page)
	try {
		const groups = async () => {
			const result = await callCreator(page, 'bibleAssets.get', {
				workId,
				assetId: neutral,
			})
			const lists = await Promise.all(
				result.candidateGroupIds.map((groupId) =>
					callCreator(page, 'bibleAssets.candidateGroup', { workId, groupId }),
				),
			)
			return lists
				.flatMap((group) => group.targets)
				.filter((target) => target.assetId === neutral)
				.flatMap((target) => target.candidates)
		}
		const before = new Set((await groups()).map((c) => c.candidateId))
		const { session } = await callCreator(page, 'session.open', {
			workId,
			role: 'painter',
			anchorKind: 'character',
			anchorId: 'alice',
		})
		const result = await callCreator(page, 'session.send', {
			workId,
			sessionId: session.sessionId,
			text: `请重绘美术资产「${neutral}」（类型：character），保留为候选供我比较。`,
		})
		expect(result.mode).toBe('started')
		const fresh = async () =>
			(await groups()).find(
				(c) => !before.has(c.candidateId) && c.state === 'pending',
			)
		await expect.poll(async () => (await fresh())?.cachePath).toMatch(/\.webp$/)
		const candidate = await fresh()
		if (!candidate?.cachePath)
			throw new Error('Missing rendered pending candidate')
		const unchanged = await player()
		expect(unchanged.publication).toEqual(publication.publication)
		expect(unchanged.registry.entries).toEqual(publication.registry.entries)
		expect(
			[...paths].some((url) => url.endsWith(`/${candidate.cachePath}`)),
		).toBe(false)
		await expect(dialogue).toContainText(text2)
		await expect(page.getByText('已更新', { exact: true })).toHaveCount(0)
	} finally {
		page.off('request', captureRequest)
		await crew.close()
	}

	// Same tool exposed to the production team's writer while playing. The
	// offline model only returns a tool request; the creator publishes it.
	let request: { id: string; source: string; sceneId: string } | undefined
	const writer = createServer(async (req, res) => {
		if (
			req.method !== 'POST' ||
			req.url !== '/v1/chat/completions' ||
			!request
		) {
			res.writeHead(404).end()
			return
		}
		const input = JSON.parse(await readText(req)) as {
			messages: { role: string; tool_call_id?: string }[]
			tools?: { function: { name: string } }[]
		}
		if (!input.tools?.some((tool) => tool.function.name === 'edit_scene')) {
			res.writeHead(400).end('The real writer must expose edit_scene.')
			return
		}
		const complete = input.messages.some(
			(message) =>
				message.role === 'tool' && message.tool_call_id === request?.id,
		)
		const delta = complete
			? { content: '已提交本次修改。' }
			: {
					tool_calls: [
						{
							index: 0,
							id: request.id,
							type: 'function',
							function: {
								name: 'edit_scene',
								arguments: JSON.stringify({
									chapterId: at.chapterId,
									sceneId: request.sceneId,
									mode: 'replace_scene',
									source: request.source,
								}),
							},
						},
					],
				}
		res.writeHead(200, { 'content-type': 'text/event-stream' })
		for (const choice of [
			{ index: 0, delta: { role: 'assistant', ...delta }, finish_reason: null },
			{ index: 0, delta: {}, finish_reason: complete ? 'stop' : 'tool_calls' },
		]) {
			const chunk = {
				id: request.id,
				object: 'chat.completion.chunk',
				choices: [choice],
			}
			res.write(`data: ${JSON.stringify(chunk)}\n\n`)
		}
		res.end('data: [DONE]\n\n')
	})
	try {
		writer.listen(0, '127.0.0.1')
		await once(writer, 'listening')
		const address = writer.address()
		if (!address || typeof address === 'string')
			throw new Error('No writer endpoint')
		await configureCrew(page, `http://127.0.0.1:${address.port}`)
		const { session } = await callCreator(page, 'session.open', {
			workId,
			role: 'writer',
			anchorKind: 'chapter',
			anchorId: at.chapterId,
		})
		const { chapter } = await callCreator(page, 'editor.snapshot', at)
		const entry = chapter.scenes[0]
		if (!entry) throw new Error('No chapter scene')
		request = {
			id: 'call-hot-update',
			sceneId: entry.sceneId,
			source: entry.nvs.replace(text2, editedText),
		}
		const turn = await callCreator(page, 'session.send', {
			workId,
			sessionId: session.sessionId,
			text: '只修改第二句台词，不改画面及其他内容。',
		})
		expect(turn.mode).toBe('started')
		await expect
			.poll(async () => {
				const read = await callCreator(page, 'session.get', {
					workId,
					sessionId: session.sessionId,
				})
				return read.entries.some(
					(entry) =>
						entry.seq > turn.entry.seq &&
						entry.messageRole === 'toolResult' &&
						entry.isError === false,
				)
			})
			.toBe(true)

		const bounds = await stage.boundingBox()
		await expect
			.poll(async () => (await player()).script)
			.toContain(`alice: “${editedText}” #0002`)
		await expect(dialogue).toContainText(editedText)
		await expect(page.getByText('已更新', { exact: true })).toBeVisible()
		const updated = await player()
		expect(updated.publication?.publicationId).not.toBe(
			publication.publication?.publicationId,
		)
		await button('快存').click()
		await expect
			.poll(async () =>
				(await take())?.stage.text.content
					.map((run) => (run.type === 'text' ? run.text : ''))
					.join(''),
			)
			.toContain(editedText)
		expect(await stage.boundingBox()).toEqual(bounds)
		await shot('player-hot-refresh')
		// The screenshot matrix changes the viewport. Compare each live update at its own resolution.
		const layerBounds = await stage.boundingBox()
		expect(layerBounds).not.toBeNull()

		const { asset } = await callCreator(page, 'bibleAssets.get', {
			workId,
			assetId: neutral,
		})
		if (!asset) throw new Error('Missing visible formal expression')
		const image = await sharp(await picture('awu-candidate-3'))
			.resize(512, 768, { fit: 'contain', background: '#00000000' })
			.png()
			.toBuffer()
		const requested = new Set<string>()
		const capture = (request: { url(): string }) =>
			requested.add(decodeURIComponent(request.url()))
		page.on('request', capture)
		try {
			await callCreator(page, 'bibleAssets.replaceUpload', {
				workId,
				assetId: neutral,
				targetRevision: asset.revision,
				filename: 'new-stage-expression.png',
				dataBase64: image.toString('base64'),
			})
			const oldPath = updated.registry.entries.find(
				(item) => item.id === neutral,
			)?.path
			const newPath = async () =>
				(await player()).registry.entries.find((item) => item.id === neutral)
					?.path
			await expect.poll(newPath).not.toBe(oldPath)
			const activePath = await newPath()
			if (!activePath) throw new Error('Updated formal layer is missing')
			await expect
				.poll(() =>
					[...requested].some((url) => url.endsWith(`/${activePath}`)),
				)
				.toBe(true)
			await expect(dialogue).toContainText(editedText)
			expect(await stage.boundingBox()).toEqual(layerBounds)
			await shot('player-hot-adopted-layer')
		} finally {
			page.off('request', capture)
		}
	} finally {
		await writer[Symbol.asyncDispose]()
	}
}
