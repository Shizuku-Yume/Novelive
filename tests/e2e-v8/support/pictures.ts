import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'
import { expect, type Page } from '@playwright/test'
import sharp from 'sharp'
import { startW4OfflineModelServer } from '../../e2e/support/agent-crew-w4-mock-server'
import { kernelSse, textSse } from '../../fixtures/kernel-sse'
import { callCreator } from './project'
import { configureCrew } from './studio'

export function picture(name: string) {
	return readFile('.workflow/research/prototype-v4-assets/' + name + '.webp')
}
// Transport-only fixture. No interception of page IPC, creator commands,
// events, files or project state. The existing W4 model handles production.
export async function pictureServer(page: Page) {
	const w4 = await startW4OfflineModelServer()
	const landscape = await Promise.all(
		['old-lighthouse', 'key-art', 'harbor-pier', 'tide-bookshop'].map(
			async (name) =>
				(
					await sharp(await picture(name))
						.resize(1920, 1080)
						.png()
						.toBuffer()
				).toString('base64'),
		),
	)
	const portraits = await Promise.all(
		['awu-standing', 'awu-candidate-2', 'awu-candidate-3'].map(async (name) =>
			(
				await sharp(await picture(name))
					.resize(708, 1280, {
						fit: 'contain',
						position: 'bottom',
						background: '#00000000',
					})
					.extend({
						top: 256,
						bottom: 0,
						left: 158,
						right: 158,
						background: '#00000000',
					})
					.png()
					.toBuffer()
			).toString('base64'),
		),
	)
	let person = 0
	let problem: unknown
	let image = 0
	const config = {
		fail: 0,
		rejectBackground: false,
		hold: false,
		inspect: false,
		requiredCG: false,
		requests: [] as string[],
		release: () => {},
	}
	const proxy = createServer(async (req, res) => {
		try {
			if (!req.url) throw new Error('Missing URL')
			const bytes = await buffer(req)
			const raw = bytes.toString()
			if (req.url.includes('/images/')) {
				config.requests.push(raw.slice(0, 220))
				if (config.hold)
					await new Promise<void>((release) => {
						config.release = release
					})
				if (
					config.fail > 0 ||
					(config.rejectBackground &&
						raw.includes('Draw a location base background'))
				) {
					if (config.fail > 0) config.fail--
					res.writeHead(400, { 'content-type': 'application/json' }).end(
						JSON.stringify({
							error: {
								code: 'invalid_image',
								message: '画面方向不符，请调整。',
							},
						}),
					)
					return
				}
				const portrait = /1024x1536|base sprite|expression/.test(raw)
				const png = portrait
					? portraits[person++ % portraits.length]
					: landscape[image++ % landscape.length]
				res.writeHead(200, { 'content-type': 'application/json' }).end(
					JSON.stringify({
						created: Math.floor(Date.now() / 1000),
						data: [{ b64_json: png }],
					}),
				)
				return
			}
			const reply = async (r: Response) =>
				res
					.writeHead(200, { 'content-type': 'text/event-stream' })
					.end(await r.text())
			if (req.url.includes('/chat/completions')) {
				const body = JSON.parse(raw) as {
					messages: { role: string; content: unknown }[]
				}
				const last = body.messages.findLast((m) => m.role === 'user')
				const user = JSON.stringify(last?.content ?? '')
				if (user.includes('只提出一份新的画面方案')) {
					await reply(textSse('把灯塔移到海湾远端，窗外保留一道暖光。'))
					return
				}
				if (config.inspect && user.includes('核对光线')) {
					const match = user.match(/核对光线「([^」]+)」候选「([^」]+)」/)
					if (!match) throw new Error(user)
					if (body.messages.at(-1)?.role === 'tool') {
						await reply(textSse('已提交修改建议。'))
						return
					}
					const detail = { pass: true, reason: '符合设定。' }
					await reply(
						kernelSse('art_inspect', {
							assetId: match[1],
							versionId: match[2],
							verdict: 'desensitize_proposal',
							scores: {
								identity: 1,
								anchors: 1,
								description: 1,
								style: 1,
								artifacts: 1,
							},
							styleItems: {
								lineWeight: detail,
								skin: detail,
								shadowDepth: detail,
								fragmentTexture: detail,
							},
							failedChecks: [],
							feedback: '改用远景。',
							desensitizeProposal: {
								reason: '灯塔的光束方向和这一场的风向不符。',
								originalVisual: '近景里的灯塔朝海面发光。',
								proposedVisual: '改成远景，灯光朝向右侧。',
							},
						}),
					)
					return
				}
			}
			const upstream = await fetch(w4.baseUrl + req.url, {
				method: req.method,
				headers: {
					'content-type': req.headers['content-type'] ?? 'application/json',
				},
				body: req.method === 'POST' ? new Uint8Array(bytes) : undefined,
				redirect: 'error',
			})
			// Only the local W4 director response is varied. Use the real art_direct
			// tool to reference the second chapter's CG instead of leaving it unused.
			if (config.requiredCG && req.url.includes('/chat/completions')) {
				const events = (await upstream.text()).split('\n').map((line) => {
					if (!line.includes('cg-ch0002-dawn') || !line.includes('art_direct'))
						return line
					const event = JSON.parse(line.slice(6))
					for (const part of event.choices[0].delta.tool_calls) {
						const fn = part.function
						if (fn.name !== 'art_direct') continue
						const direct = JSON.parse(fn.arguments)
						if (direct.chapterId !== 'ch0002') continue
						const [scene] = direct.scenes
						scene.directives = [
							{
								atLineId: scene.directives[0].atLineId,
								op: 'cg',
								asset: 'cg-ch0002-dawn',
							},
						]
						fn.arguments = JSON.stringify(direct)
						config.fail = 8
					}
					return 'data: ' + JSON.stringify(event)
				})
				res
					.writeHead(upstream.status, { 'content-type': 'text/event-stream' })
					.end(events.join('\n'))
				return
			}
			res
				.writeHead(upstream.status, {
					'content-type':
						upstream.headers.get('content-type') ?? 'application/json',
				})
				.end(Buffer.from(await upstream.arrayBuffer()))
		} catch (e) {
			problem = e
			res.destroy(e instanceof Error ? e : new Error(String(e)))
		}
	})
	proxy.listen(0, '127.0.0.1')
	await once(proxy, 'listening')
	const close = async () => {
		config.release()
		await Promise.all([proxy[Symbol.asyncDispose](), w4.close()])
		if (problem) throw problem
	}
	try {
		const addr = proxy.address()
		if (!addr || typeof addr === 'string') throw new Error('Missing port')
		await configureCrew(page, 'http://127.0.0.1:' + addr.port)
		return Object.assign(config, { close })
	} catch (e) {
		await close()
		throw e
	}
}

export async function draw(
	page: Page,
	workId: string,
	assetId: string,
	kind: 'cg' | 'main-visual' | 'character',
	inspect = false,
) {
	async function send(role: 'painter' | 'art_supervisor', text: string) {
		const {
			session: { sessionId },
		} = await callCreator(page, 'session.open', {
			workId,
			role,
			anchorKind:
				kind === 'main-visual'
					? 'style'
					: kind === 'character'
						? 'character'
						: 'cg',
			anchorId:
				kind === 'main-visual'
					? workId
					: kind === 'character'
						? 'alice'
						: assetId,
		})
		const turn = await callCreator(page, 'session.send', {
			workId,
			sessionId,
			text,
		})
		expect(turn.mode).toBe('started')
		await expect
			.poll(
				async () => {
					const result = await callCreator(page, 'session.get', {
						workId,
						sessionId,
					})
					return (
						result.session.status === 'done' &&
						result.entries.some(
							(e) =>
								e.seq > turn.entry.seq &&
								e.messageRole === 'assistant' &&
								e.text,
						)
					)
				},
				{ timeout: 30000 },
			)
			.toBe(true)
	}
	const scope = { workId, assetId }
	async function pending() {
		const data = await callCreator(page, 'bibleAssets.get', scope)
		const list = await Promise.all(
			data.candidateGroupIds.map((groupId) =>
				callCreator(page, 'bibleAssets.candidates', { ...scope, groupId }),
			),
		)
		return list.flatMap((g) =>
			g.candidates
				.filter((c) => c.state === 'pending')
				.map((c) => c.candidateId),
		)
	}
	const old = (
		await callCreator(page, 'bibleAssets.list', { workId })
	).assets.some((a) => a.assetId === assetId)
		? await pending()
		: []
	await send(
		'painter',
		'请重绘美术资产「' +
			assetId +
			'」（类型：' +
			kind +
			'），保留为候选供我比较。',
	)
	const id = (await pending()).find((id) => !old.includes(id))
	if (!id) throw new Error('缺少新增候选：' + assetId)
	if (inspect)
		await send(
			'art_supervisor',
			'核对光线「' + assetId + '」候选「' + id + '」',
		)
	return id
}
