import { once } from 'node:events'
import { createServer } from 'node:http'
import { buffer } from 'node:stream/consumers'
import type { Page } from '@playwright/test'
import { startW4OfflineModelServer } from '../../e2e/support/agent-crew-w4-mock-server'
import {
	kernelRequest,
	kernelRequestText,
	kernelSse,
	kernelSseTurn,
	textSse,
} from '../../fixtures/kernel-sse'
import { configureCrew } from './studio'

export const stoppedReason = '本章审稿重复要求返修，但剧本没有变化。'
export const reviseSummary = '请校正本章开场线索。'
export const fixA = '请先把本场名改成雨夜钥匙。'
export const fixB = '请让第 2 行台词明确交代门边的钥匙。'
export const humanLine = '你终于来了。门边的钥匙在我这里。'
export const noteLine = '已核对本章修改要求并落盘指定台词。'
export const chat = '请先读现稿，然后只把本章第 2 行台词改成：' + humanLine
export const newerLine = humanLine + '灯下还有一张纸条。'
export const concurrentChat = '请现在更新已落盘的台词：' + newerLine
export const rewrittenLine = '门边的钥匙在我这里。先看这张地图。'
export const preReviewCheck = '核对人工改稿中的门边钥匙线索。'
export const redoLine = '另一份独立重做：钥匙放在灯旁。'

const initial = [
	'scene 雨夜走廊',
	'source p0001-p0002',
	'',
	': 夜色沉沉，细雨敲打着旧校舍的玻璃窗。 #0001',
	'alice: “你终于来了。” #0002',
].join('\n')
const revised = initial.replace('scene 雨夜走廊', 'scene 雨夜钥匙')
const equivalent = revised
	.replace('#0001', '#bb01')
	.replace('#0002', '#bb02')
	.replace('\n\n:', '\n\n\n:')
// Only the textual review/writer responses depend on this scenario. All other
// calls use the unchanged repository fixture over their actual model HTTP path.
const allowed = new Set([
	'/v1/chat/completions',
	'/v1/images/generations',
	'/v1/images/edits',
	'/v1/models',
])
type Entry = {
	role: string
	status?: number
	phase?: number
	sawHuman?: boolean
	sawNewer?: boolean
	sawFix?: boolean
	sawDraft?: boolean
	roundLabel?: string
	verdict?: string
}

export async function recoveryProvider(
	page: Page,
	chapterId: string,
	standalone = false,
) {
	const upstream = await startW4OfflineModelServer()
	const events: Entry[] = []
	const errors: string[] = []
	let requestReviews = 0
	let writes = 0
	let chatCalls = 0
	let directing = 0
	let holdReview:
		| {
				reached: ReturnType<typeof Promise.withResolvers<Entry>>
				release: ReturnType<typeof Promise.withResolvers<void>>
		  }
		| undefined
	let chatTarget:
		| {
				sceneId: string
				lineId: string
				expectedRevision: number
				replacement?: string
		  }
		| undefined
	const server = createServer(async (req, res) => {
		try {
			if (!req.url || !allowed.has(req.url))
				throw new Error('Unexpected loopback route: ' + req.url)
			const raw = req.method === 'GET' ? undefined : await buffer(req)
			const parsed =
				req.url === '/v1/chat/completions' ? JSON.parse(String(raw)) : undefined
			const kernel = kernelRequest(parsed)
			const { messages = [] } = kernel.body
			const system = kernelRequestText({
				messages: messages.filter((m) => m.role === 'system').slice(0, 1),
			})
			const latestUser = kernelRequestText({
				messages: messages.filter((m) => m.role === 'user').slice(-1),
			})
			const tail = kernelRequestText({ messages: messages.slice(-2) })
			let current: Entry | undefined
			let reply: Response | undefined
			if (parsed && latestUser.includes('只读检查：' + preReviewCheck)) {
				if (kernel.tools.length) throw new Error('只读检查不应携带工具。')
				current = {
					role: 'pre-review-check',
					sawHuman: latestUser.includes(humanLine),
				}
				reply = textSse({
					verdict: 'pass',
					summary: '已核对落盘改稿的钥匙线索。',
				})
			} else if (parsed && kernel.tools.includes('review_submit')) {
				const phase = requestReviews++ % 3
				const round = Math.floor((requestReviews - 1) / 3)
				const human = phase === 1 && tail.includes(humanLine)
				const rewritten = phase === 1 && tail.includes(rewrittenLine)
				current = {
					role: 'reviewer',
					phase,
					sawHuman: human,
					sawNewer: phase === 1 && tail.includes(newerLine),
					sawDraft: tail.includes('夜色沉沉'),
					roundLabel: latestUser.match(/第 \d+ 轮审校/)?.[0],
				}
				if (round > 3) throw new Error('Unexpected extra reviewer turn')
				if (phase === 0)
					reply = kernelSseTurn('对照原文与现稿。', [
						{ name: 'source_read', args: { chapterId, offset: 0, limit: 20 } },
						{ name: 'script_read_chapter', args: { chapterId } },
					])
				else if (phase === 2) reply = textSse('已提交本轮审稿。')
				else if (human || rewritten) {
					current.verdict = 'pass'
					reply = kernelSse('review_submit', {
						chapterId,
						verdict: 'pass',
						summary: '已核对：门边的钥匙线索已修复。',
						issues: [],
					})
				} else {
					current.verdict = 'revise'
					const guidance = round === 0 ? fixA : fixB
					reply = kernelSseTurn('退回修改。', [
						{
							name: 'review_return_to_writer',
							args: {
								chapterId,
								summary: reviseSummary,
								requiredFixes: [
									{
										sourceParagraphId: 'p0001',
										issue: '开场线索需要明确。',
										guidance,
									},
									...(round === 1
										? [
												'精简旁白',
												'统一角色称谓',
												'调整停顿',
												'保留结尾的雨声',
											].map((guidance) => ({ issue: '核对开场节奏', guidance }))
										: []),
								],
							},
						},
						{
							name: 'review_submit',
							args: {
								chapterId,
								verdict: 'revise',
								summary: '本章开场需要返修。',
								issues: [],
							},
						},
					])
				}
				if (phase === 1 && holdReview) {
					holdReview.reached.resolve(current)
					await holdReview.release.promise
					holdReview = undefined
				}
			} else if (parsed && kernel.tools.includes('art_direct')) {
				const phase = directing++
				current = {
					role: 'director',
					phase,
					sawHuman: tail.includes(humanLine),
				}
				if (phase === 0) reply = kernelSse('script_read_chapter', { chapterId })
				else if (phase === 1) {
					const sceneId = tail.match(/--- 场景 ([0-9a-f]{8})/)?.[1]
					const afterLineId = tail.match(/#([0-9a-f]{4})/)?.[1]
					if (!sceneId || !afterLineId)
						throw new Error('分镜未读到实际场次与锚点')
					reply = kernelSse('art_direct', {
						chapterId,
						sceneId,
						directives: [
							{
								afterLineId,
								op: 'show',
								asset: 'alice/casual/neutral',
								slot: 'center',
							},
						],
					})
				} else if (phase === 2) reply = textSse('已在现稿加入出场动作。')
				else throw new Error('分镜步骤意外重复请求')
			} else if (
				parsed &&
				(latestUser.includes(chat) || latestUser.includes(concurrentChat))
			) {
				const phase = chatCalls++ % 3
				current = {
					role: 'writer-chat',
					phase,
					sawDraft: tail.includes('夜色沉沉'),
				}
				if (!chatTarget)
					throw new Error('Chat target must come from the real editor snapshot')
				const {
					sceneId,
					lineId,
					expectedRevision,
					replacement = humanLine,
				} = chatTarget
				if (phase === 0) {
					if (!kernel.tools.includes('script_read_chapter'))
						throw new Error('Writer chat lacks script_read_chapter')
					reply = kernelSse('script_read_chapter', { chapterId })
				} else if (phase === 1) {
					if (!kernel.tools.includes('edit_scene'))
						throw new Error('Writer chat lacks edit_scene')
					reply = kernelSse('edit_scene', {
						chapterId,
						sceneId,
						expectedRevision,
						mode: 'replace_lines',
						edits: [
							{
								lineId,
								newLine: standalone
									? ': ' + replacement
									: 'alice: “' + replacement + '”',
							},
						],
						summary: '已按对话修改本章第 2 行。',
					})
				} else if (phase === 2) reply = textSse(noteLine)
				else throw new Error('Unexpected extra writer chat request')
			} else if (
				parsed &&
				!kernel.tools.length &&
				system.includes('# 编剧（Writer）') &&
				kernel.text.includes('.nvs')
			) {
				const phase = writes++
				current = {
					role: 'writer',
					phase,
					sawFix: latestUser.includes(fixA) || latestUser.includes(fixB),
					sawDraft: kernel.text.includes('本轮返修的完整现稿'),
					sawHuman: kernel.text.includes(humanLine),
				}
				if (phase > 4)
					throw new Error('Unexpected extra pipeline writer request: ' + phase)
				const draft = latestUser.includes('返工要求：')
					? revised.replace('你终于来了。', redoLine)
					: phase >= 3 && !current.sawFix
						? revised.replace('你终于来了。', rewrittenLine)
						: [initial, revised, equivalent, revised, equivalent][phase]
				reply = textSse(standalone ? draft.replace('alice: ', ': ') : draft)
			} else {
				const count = upstream.requests.length
				reply = await fetch(upstream.baseUrl + req.url, {
					method: req.method,
					headers: {
						'content-type': req.headers['content-type'] ?? 'application/json',
					},
					body: raw && new Uint8Array(raw),
					redirect: 'error',
				})
				const request = upstream.requests[count]
				current = { role: request?.roleHint ?? req.url }
			}
			events.push({ ...current, status: reply.status })
			res
				.writeHead(reply.status, {
					'content-type':
						reply.headers.get('content-type') ?? 'application/json',
				})
				.end(Buffer.from(await reply.arrayBuffer()))
		} catch (error) {
			errors.push(String(error))
			res
				.writeHead(422, { 'content-type': 'application/json' })
				.end(JSON.stringify({ error: { message: String(error) } }))
		}
	})
	server.listen(0, '127.0.0.1')
	await once(server, 'listening')
	const address = server.address()
	if (!address || typeof address === 'string')
		throw new Error('Offline fixture did not bind loopback')
	const close = async () => {
		holdReview?.release.resolve()
		server.closeAllConnections()
		await server[Symbol.asyncDispose]()
		await upstream.close()
	}
	try {
		await configureCrew(page, 'http://127.0.0.1:' + address.port)
		return {
			events,
			errors,
			close,
			holdNextReviewAfterRead() {
				if (holdReview) throw new Error('已有等待放行的审稿请求')
				const reached = Promise.withResolvers<Entry>()
				const release = Promise.withResolvers<void>()
				holdReview = { reached, release }
				return { reached: reached.promise, release: release.resolve }
			},
			setChatTarget(target: NonNullable<typeof chatTarget>) {
				chatTarget = target
			},
		}
	} catch (error) {
		await close()
		throw error
	}
}
