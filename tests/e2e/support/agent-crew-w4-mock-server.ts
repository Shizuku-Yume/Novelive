import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from 'node:http'
import sharp from 'sharp'

interface ChatMessage {
	role?: string
	content?: unknown
	tool_calls?: Array<{ function?: { name?: string; arguments?: string } }>
}

interface ChatCompletionRequest {
	model?: string
	stream?: boolean
	messages?: ChatMessage[]
	tools?: Array<{ function?: { name?: string } }>
}

export interface W4OfflineModelServer {
	readonly port: number
	readonly baseUrl: string
	readonly requests: Array<{ path: string; roleHint: string }>
	holdNextImages(hold: boolean): void
	waitForHeldImage(timeoutMs?: number): Promise<void>
	releaseHeldImages(): void
	getHeldImageCount(): number
	getAbortedRequestCount(): number
	close(): Promise<void>
}

let cachedPortraitPng: Promise<Buffer> | undefined
let cachedLandscapePng: Promise<Buffer> | undefined

function getPortraitPng(): Promise<Buffer> {
	if (!cachedPortraitPng) {
		const width = 1024
		const height = 1536
		const raw = Buffer.alloc(width * height * 4, 0)
		for (let y = 200; y < height; y += 1) {
			for (let x = 200; x < 824; x += 1) {
				const offset = (y * width + x) * 4
				raw[offset] = 74
				raw[offset + 1] = 136
				raw[offset + 2] = 212
				raw[offset + 3] = 255
			}
		}
		cachedPortraitPng = sharp(raw, {
			raw: { width, height, channels: 4 },
		})
			.png()
			.toBuffer()
	}
	return cachedPortraitPng
}

function getLandscapePng(): Promise<Buffer> {
	if (!cachedLandscapePng) {
		const width = 1920
		const height = 1080
		const raw = Buffer.alloc(width * height * 3)
		for (let i = 0; i < width * height; i += 1) {
			const offset = i * 3
			raw[offset] = 28
			raw[offset + 1] = 42
			raw[offset + 2] = 74
		}
		for (let y = 160; y < 920; y += 1) {
			for (let x = 320; x < 1600; x += 1) {
				const offset = (y * width + x) * 3
				raw[offset] = 186
				raw[offset + 1] = 202
				raw[offset + 2] = 228
			}
		}
		cachedLandscapePng = sharp(raw, {
			raw: { width, height, channels: 3 },
		})
			.png()
			.toBuffer()
	}
	return cachedLandscapePng
}

function extractText(content: unknown): string {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return ''
	return content
		.map((block) => {
			if (
				typeof block === 'object' &&
				block !== null &&
				'type' in block &&
				block.type === 'text' &&
				'text' in block &&
				typeof block.text === 'string'
			) {
				return block.text
			}
			return ''
		})
		.filter(Boolean)
		.join('\n')
}

function flattenMessages(received: readonly ChatMessage[] = []): {
	systemText: string
	lastUserText: string
	toolMessages: string[]
	allText: string
	toolResultCount: number
} {
	// 工具回执里的图由协议另放进一条 user 消息，不是新的指令。
	const messages = received.filter(
		({ role, content }) =>
			role !== 'user' ||
			!extractText(content).startsWith('Attached image(s) from tool result:'),
	)
	const systemText = messages
		.filter((m) => m.role === 'system')
		.map((m) => extractText(m.content))
		.join('\n')
	const userMessages = messages
		.filter((m) => m.role === 'user')
		.map((m) => extractText(m.content))
	let lastUserIdx = -1
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		if (messages[i]?.role === 'user') {
			lastUserIdx = i
			break
		}
	}
	const turnMessages =
		lastUserIdx >= 0 ? messages.slice(lastUserIdx + 1) : messages
	const toolMessages = turnMessages
		.filter((m) => m.role === 'tool')
		.map((m) => extractText(m.content))
	const allText = messages.map((m) => extractText(m.content)).join('\n')
	return {
		systemText,
		lastUserText: userMessages.at(-1) ?? '',
		toolMessages,
		allText,
		toolResultCount: toolMessages.length,
	}
}

async function readBodyBuffer(req: IncomingMessage): Promise<Buffer> {
	const chunks: Buffer[] = []
	for await (const chunk of req) {
		chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
	}
	return Buffer.concat(chunks)
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { 'content-type': 'application/json' })
	res.end(JSON.stringify(body))
}

function writeSseText(res: ServerResponse, text: string): void {
	res.writeHead(200, {
		'content-type': 'text/event-stream',
		'cache-control': 'no-cache',
	})
	const chunk1 = {
		id: 'chatcmpl-w4',
		object: 'chat.completion.chunk',
		choices: [
			{
				index: 0,
				delta: { role: 'assistant', content: text },
				finish_reason: null,
			},
		],
	}
	const chunk2 = {
		id: 'chatcmpl-w4',
		object: 'chat.completion.chunk',
		choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
		usage: { prompt_tokens: 24, completion_tokens: 12, total_tokens: 36 },
	}
	res.write(`data: ${JSON.stringify(chunk1)}\n\n`)
	res.write(`data: ${JSON.stringify(chunk2)}\n\n`)
	res.write('data: [DONE]\n\n')
	res.end()
}

function writeSseToolCalls(
	res: ServerResponse,
	calls: readonly { id: string; name: string; args: unknown }[],
	content?: string,
): void {
	res.writeHead(200, {
		'content-type': 'text/event-stream',
		'cache-control': 'no-cache',
	})
	const chunk1 = {
		id: 'chatcmpl-w4',
		object: 'chat.completion.chunk',
		choices: [
			{
				index: 0,
				delta: {
					role: 'assistant',
					...(content ? { content } : {}),
					tool_calls: calls.map((call, index) => ({
						index,
						id: call.id,
						type: 'function',
						function: {
							name: call.name,
							arguments: JSON.stringify(call.args),
						},
					})),
				},
				finish_reason: null,
			},
		],
	}
	const chunk2 = {
		id: 'chatcmpl-w4',
		object: 'chat.completion.chunk',
		choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
		usage: { prompt_tokens: 28, completion_tokens: 14, total_tokens: 42 },
	}
	res.write(`data: ${JSON.stringify(chunk1)}\n\n`)
	res.write(`data: ${JSON.stringify(chunk2)}\n\n`)
	res.write('data: [DONE]\n\n')
	res.end()
}

export async function startW4OfflineModelServer(
	staging: { requiredCG?: boolean; smileChapter?: 'ch0001' | 'ch0002' } = {},
): Promise<W4OfflineModelServer> {
	let callSeq = 0
	let holdImages = false
	let abortedCount = 0
	const heldWaiters: Array<() => void> = []
	const heldReleases: Array<() => void> = []
	const requests: Array<{ path: string; roleHint: string }> = []

	const nextCallId = () => `call_w4_${++callSeq}`

	const server = createServer(async (req, res) => {
		const url = new URL(req.url ?? '/', 'http://127.0.0.1')
		const pathname = url.pathname

		if (req.method === 'GET' && pathname.endsWith('/models')) {
			requests.push({ path: pathname, roleHint: 'models' })
			sendJson(res, 200, {
				object: 'list',
				data: [
					{ id: 'w4-text-model', object: 'model', owned_by: 'w4-offline' },
					{ id: 'w4-image-model', object: 'model', owned_by: 'w4-offline' },
				],
			})
			return
		}

		if (
			req.method === 'POST' &&
			(pathname.endsWith('/images/generations') ||
				pathname.endsWith('/images/edits'))
		) {
			const raw = await readBodyBuffer(req)
			const bodyText = raw.toString('utf8')
			requests.push({ path: pathname, roleHint: 'image' })

			if (holdImages) {
				let wasAborted = false
				let cleanupAbort = () => {}
				const waitForRelease = new Promise<void>((resolve) => {
					const release = () => {
						cleanupAbort()
						resolve()
					}
					const onAbort = () => {
						if (!res.writableFinished && !wasAborted) {
							wasAborted = true
							abortedCount += 1
							cleanupAbort()
							resolve()
						}
					}
					cleanupAbort = () => {
						res.off('close', onAbort)
						req.socket?.off('close', onAbort)
					}
					heldReleases.push(release)
					res.on('close', onAbort)
					req.socket?.on('close', onAbort)
				})
				if (res.destroyed || req.socket?.destroyed) {
					wasAborted = true
					abortedCount += 1
					cleanupAbort()
				} else {
					for (const waiter of heldWaiters.splice(0, heldWaiters.length)) {
						waiter()
					}
					await waitForRelease
					cleanupAbort()
				}
				if (wasAborted || res.destroyed || res.writableEnded) {
					return
				}
			}

			const isPortrait =
				bodyText.includes('1024x1536') ||
				bodyText.includes('base sprite') ||
				bodyText.includes('expression')
			const png = isPortrait ? await getPortraitPng() : await getLandscapePng()
			sendJson(res, 200, {
				created: Math.floor(Date.now() / 1000),
				data: [{ b64_json: png.toString('base64') }],
			})
			return
		}

		if (req.method === 'POST' && pathname.endsWith('/chat/completions')) {
			const raw = await readBodyBuffer(req)
			const body = JSON.parse(raw.toString('utf8')) as ChatCompletionRequest
			const toolNames = (body.tools ?? [])
				.map((t) => t.function?.name)
				.filter((name): name is string => Boolean(name))
			const {
				systemText,
				lastUserText,
				toolMessages,
				allText,
				toolResultCount,
			} = flattenMessages(body.messages)

			let roleHint = 'text'
			if (toolNames.includes('workflow_read_plan')) roleHint = 'producer'
			else if (toolNames.includes('bible_write')) roleHint = 'archivist'
			else if (toolNames.includes('art_paint')) roleHint = 'painter'
			else if (toolNames.includes('art_inspect')) roleHint = 'art_supervisor'
			else if (toolNames.includes('review_submit')) roleHint = 'reviewer'
			else if (toolNames.includes('art_direct')) roleHint = 'director'
			else if (systemText.includes('# 编剧备料（Writer notes）'))
				roleHint = 'writer_notes'
			else if (
				toolNames.includes('edit_scene') ||
				(!toolNames.length &&
					allText.includes('# 编剧（Writer）') &&
					allText.includes('.nvs'))
			)
				roleHint = 'writer'
			requests.push({ path: pathname, roleHint })

			if (body.stream === false) {
				sendJson(res, 200, {
					id: 'chatcmpl-w4-sync',
					object: 'chat.completion',
					choices: [
						{
							index: 0,
							message: { role: 'assistant', content: '连接测试成功。' },
							finish_reason: 'stop',
						},
					],
					usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
				})
				return
			}

			// 1. Producer
			if (roleHint === 'producer') {
				if (toolResultCount === 0 && !lastUserText.includes('定稿')) {
					writeSseToolCalls(res, [
						{ id: nextCallId(), name: 'workflow_read_plan', args: {} },
					])
					return
				}
				if (lastUserText.includes('定稿') || lastUserText.includes('对了')) {
					writeSseText(
						res,
						'已收到你的口头定稿确认，主视觉画风与第一章主要角色立绘定稿已锁定，可以继续推进第一章制作。',
					)
					return
				}
				writeSseText(
					res,
					'制片统筹已核对当前工作流计划与门禁，请按节奏确认分卷目录、插图筛选与视觉定稿。',
				)
				return
			}

			// 2. Archivist
			if (roleHint === 'archivist') {
				if (lastUserText.includes('现在核对')) {
					writeSseText(res, '原书插图已看过，留给创作者核对。')
					return
				}
				if (toolResultCount === 0) {
					writeSseToolCalls(res, [
						{
							id: nextCallId(),
							name: 'source_read',
							args: { chapterId: 'ch0001', offset: 0, limit: 20 },
						},
						{
							id: nextCallId(),
							name: 'bible_write',
							args: {
								collection: 'character',
								entry: {
									id: 'alice',
									name: '爱丽丝',
									aliases: ['Alice'],
									major: true,
									identity: '雨夜提灯来到旧校舍的少女旅人',
									personality: '冷静细致、温和坚定',
									speech: '轻声细语但条理清晰',
									appearance: {
										description:
											'深色长风衣与暖白衬衣，金色及肩短发，手提复古提灯',
										anchorFeatures: [
											'金色及肩短发',
											'深青色风衣',
											'复古铜框提灯',
										],
									},
									costumes: [
										{
											id: 'casual',
											name: '日常风衣',
											description: '深青色风衣配暖白内搭',
										},
									],
									expressions: [
										{ id: 'neutral', description: '平静自然凝视前方' },
										{ id: 'smile', description: '微微颔首露出浅笑' },
									],
									firstSeenChapter: 'ch0001',
									status: 'draft',
								},
							},
						},
						{
							id: nextCallId(),
							name: 'bible_write',
							args: {
								collection: 'location',
								entry: {
									id: 'corridor',
									name: '旧校舍走廊',
									description: '木质长窗映着细雨与微弱灯光的老旧教学楼走廊',
									variants: [{ id: 'day', description: '阴雨暮色光线' }],
									status: 'draft',
								},
							},
						},
						{
							id: nextCallId(),
							name: 'bible_write',
							args: {
								collection: 'style',
								entry: {
									id: 'cel-watercolor',
									description:
										'清透水彩赛璐璐动画质感，细腻轮廓线与柔和雨夜光影',
									narration: '克制而富氛围感的视觉小说旁白基调',
									status: 'draft',
								},
							},
						},
						{
							id: nextCallId(),
							name: 'bible_write',
							args: {
								collection: 'glossary',
								entry: {
									id: 'lantern',
									original: '提灯',
									written: '提灯',
									category: '道具',
									note: '爱丽丝随身携带的复古铜框提灯',
									status: 'confirmed',
								},
							},
						},
						{
							id: nextCallId(),
							name: 'bible_write',
							args: {
								collection: 'outline',
								entry: {
									overview:
										'爱丽丝在雨夜旧校舍与提灯结缘，次日清晨启程远行，全卷两章从相遇到出发。',
									chapters: [
										{ chapterId: 'ch0001', progress: '雨夜初遇' },
										{ chapterId: 'ch0002', progress: '晨光启程' },
									],
									summary: '两章短篇：雨夜初遇、晨光启程。',
								},
							},
						},
					])
					return
				}
				writeSseText(
					res,
					'已完成原文读取与卷级设定集整理：登记核心角色爱丽丝、场景旧校舍走廊、水彩赛璐璐画风与关键术语。',
				)
				return
			}

			// 3. Painter
			if (roleHint === 'painter') {
				if (toolResultCount === 0) {
					if (lastUserText.includes('首章视觉定调')) {
						writeSseToolCalls(res, [
							{
								id: nextCallId(),
								name: 'art_paint',
								args: {
									assetId: 'main_visual',
									kind: 'main-visual',
									subject: '雨夜旧校舍走廊尽头提灯而立的少女爱丽丝',
									pose: '面向镜头站立，右手轻提发光铜框提灯',
									camera: '中景平视构图，留出呼吸空间',
									lighting: '暖色提灯微光与冷青色窗外雨夜形成对比',
									mood: '静谧悬疑又带有温柔期待的开篇氛围',
								},
							},
						])
						return
					}
					const assetMatch = lastUserText.match(/美术资产「([^」]+)」/)
					const assetId = assetMatch?.[1] ?? 'alice/casual/neutral'
					const kindMatch = lastUserText.match(/类型：([^，）]+)/)
					const kind = (kindMatch?.[1]?.trim() ?? 'character') as
						| 'character'
						| 'expression'
						| 'location'
						| 'variant'
						| 'cg'
						| 'main-visual'
					const isExpression =
						kind === 'expression' || assetId.endsWith('/smile')
					const isLocation =
						kind === 'location' || assetId.startsWith('corridor/')
					writeSseToolCalls(res, [
						{
							id: nextCallId(),
							name: 'art_paint',
							args: {
								assetId,
								kind,
								...(isExpression
									? { baseAssetId: 'alice/casual/neutral' }
									: {}),
								subject: isLocation
									? '木质长窗与雨夜水光的旧校舍走廊室内场景'
									: '金色短发少女爱丽丝身穿深青色风衣与暖白衬衣，手持提灯',
								pose: isLocation
									? '空镜走廊透视构图，尽头微光洒在木地板上'
									: '正面站姿半身立绘，头顶与双侧保留完整安全留白',
								lighting: isLocation
									? '窗外雨夜冷蓝天光与走廊尽头暖色壁灯映照'
									: '正面均匀柔和自然光照',
								mood: isExpression
									? '温柔微笑且神情克制'
									: '沉静典雅的日系小说氛围',
								...(isExpression
									? { expressionCue: '嘴角微微上扬，眼神柔和温和' }
									: {}),
							},
						},
					])
					return
				}
				writeSseText(res, '候选图像绘制与技术校验已完成。')
				return
			}

			// 4. Art Supervisor
			if (roleHint === 'art_supervisor') {
				if (lastUserText.includes('首章视觉定调')) {
					if (toolResultCount === 0) {
						writeSseToolCalls(res, [
							{
								id: nextCallId(),
								name: 'assets_read',
								args: { action: 'list_candidates', assetId: 'main_visual' },
							},
						])
						return
					}
					if (toolResultCount === 1) {
						const versionMatch = (toolMessages[0] ?? '').match(
							/候选图\s+([^\s（]+)/,
						)
						writeSseToolCalls(res, [
							{
								id: nextCallId(),
								name: 'art_inspect',
								args: {
									assetId: 'main_visual',
									versionId: versionMatch?.[1] ?? 'v1',
									verdict: 'pass',
									scores: {
										identity: 0.93,
										anchors: 0.92,
										description: 0.91,
										style: 0.94,
										artifacts: 0.95,
									},
									styleItems: {
										lineWeight: { pass: true, reason: '线条流畅干净' },
										skin: { pass: true, reason: '肤色通透自然' },
										shadowDepth: { pass: true, reason: '明暗层次清晰' },
										fragmentTexture: { pass: true, reason: '画面整洁无杂纹' },
									},
									failedChecks: [],
									feedback: '主视觉符合水彩赛璐璐基调，验收通过。',
								},
							},
						])
						return
					}
					writeSseText(res, '首章视觉定调验收通过。')
					return
				}

				if (toolResultCount === 0) {
					const assetMatch = lastUserText.match(/资产「([^」]+)」/)
					const versionMatch = lastUserText.match(/候选版本「([^」]+)」/)
					writeSseToolCalls(res, [
						{
							id: nextCallId(),
							name: 'art_inspect',
							args: {
								assetId: assetMatch?.[1] ?? 'alice/casual/neutral',
								versionId: versionMatch?.[1] ?? 'v1',
								verdict: 'pass',
								scores: {
									identity: 0.94,
									anchors: 0.93,
									description: 0.91,
									style: 0.92,
									artifacts: 0.95,
								},
								styleItems: {
									lineWeight: { pass: true, reason: '线稿均匀' },
									skin: { pass: true, reason: '肤色自然' },
									shadowDepth: { pass: true, reason: '光影准确' },
									fragmentTexture: { pass: true, reason: '无碎片纹理' },
								},
								failedChecks: [],
								feedback: '立绘与背景均符合设定集约束，准予采用。',
							},
						},
					])
					return
				}
				writeSseText(res, '美术监修验收通过。')
				return
			}

			// 5. Reviewer
			if (roleHint === 'reviewer') {
				const chMatch = allText.match(/（(ch\d+)[，,）]/)
				const chapterId = chMatch?.[1] ?? 'ch0001'
				if (toolResultCount === 0) {
					writeSseToolCalls(res, [
						{
							id: nextCallId(),
							name: 'source_read',
							args: { chapterId, offset: 0, limit: 20 },
						},
						{
							id: nextCallId(),
							name: 'script_read_chapter',
							args: { chapterId },
						},
					])
					return
				}
				if (toolResultCount === 2) {
					writeSseToolCalls(res, [
						{
							id: nextCallId(),
							name: 'review_submit',
							args: {
								chapterId,
								verdict: 'pass',
								summary: '忠实还原原作段落与角色台词，剧本格式规范，准予放行。',
								issues: [],
							},
						},
					])
					return
				}
				writeSseText(res, '审稿完成，已提交通过结论。')
				return
			}

			// 6. Director
			if (roleHint === 'director') {
				const chMatch = allText.match(/（(ch\d+)）/)
				const chapterId = chMatch?.[1] ?? 'ch0001'
				if (toolResultCount === 0) {
					writeSseToolCalls(res, [
						{
							id: nextCallId(),
							name: 'script_read_chapter',
							args: { chapterId },
						},
					])
					return
				}
				if (toolResultCount === 1) {
					const sceneMatch = toolMessages[0]?.match(/--- 场景 ([0-9a-f]{8})/)
					// 通常从第二句摆台；派生表情用例让爱丽丝在首句先微笑，再恢复常态。
					const lineId =
						[...(toolMessages[0]?.matchAll(/#([0-9a-f]{4})/g) ?? [])][1]?.[1] ??
						''
					const sceneId = sceneMatch?.[1] ?? '00000001'
					const smile =
						staging.smileChapter === chapterId
							? [
									{
										atLineId: chapterId === 'ch0001' ? '' : lineId,
										op: 'show',
										asset: 'alice/casual/smile',
										slot: 'center',
									},
								]
							: []
					const smileArt = smile.length
						? [
								{
									id: 'alice/casual/smile',
									kind: 'expression',
									characterId: 'alice',
									base: 'alice/casual/neutral',
									name: '爱丽丝微笑表情差分',
									description: '爱丽丝微笑表情差分',
								},
							]
						: []
					if (chapterId === 'ch0001') {
						writeSseToolCalls(res, [
							{
								id: nextCallId(),
								name: 'art_direct',
								args: {
									chapterId,
									summary: '雨夜用远景交代环境，让人物的动作成为画面重点。',
									scenes: [
										{
											sceneId,
											directives: [
												...smile,
												{
													atLineId: lineId,
													op: 'bg',
													asset: 'corridor/day',
												},
												{
													atLineId: lineId,
													op: 'show',
													asset: 'alice/casual/neutral',
													slot: 'center',
												},
											],
											newAssets: [
												{
													id: 'alice/casual/neutral',
													kind: 'character',
													characterId: 'alice',
													name: '爱丽丝雨夜提灯常服基准立绘',
													description: '爱丽丝雨夜提灯常服基准立绘',
												},
												...smileArt,
												{
													id: 'corridor/day',
													kind: 'location',
													locationId: 'corridor',
													name: '旧校舍走廊背景',
													description: '旧校舍走廊背景',
												},
											],
										},
									],
								},
							},
						])
						return
					}
					writeSseToolCalls(res, [
						{
							id: nextCallId(),
							name: 'art_direct',
							args: {
								chapterId,
								summary: '雨夜用远景交代环境，让人物的动作成为画面重点。',
								scenes: [
									{
										sceneId,
										directives: [
											{
												atLineId: lineId,
												op: 'bg',
												asset: 'corridor/day',
											},
											...(smile.length
												? smile
												: [
														{
															atLineId: lineId,
															op: 'show',
															asset: 'alice/casual/neutral',
															slot: 'center',
														},
													]),
											...(staging.requiredCG
												? [
														{
															atLineId: lineId,
															op: 'cg',
															asset: 'cg-ch0002-dawn',
														},
													]
												: []),
										],
										...(staging.requiredCG && {
											aftermath: [{ lineId, mode: 'end' }],
										}),
										newAssets: [
											...smileArt,
											{
												id: 'cg-ch0002-dawn',
												kind: 'cg',
												characters: ['alice'],
												name: '晨光庭院钟楼事件 CG',
												description: '晨光庭院钟楼事件 CG',
											},
										],
									},
								],
							},
						},
					])
					return
				}
				writeSseText(res, '已完成本章舞台分镜调度与资产清单登记。')
				return
			}

			if (roleHint === 'writer_notes') {
				writeSseText(
					res,
					'备料笔记：以 p0001 的场景开场，保留 p0002 的对话和人物身份。',
				)
				return
			}
			// 7. Writer
			if (roleHint === 'writer') {
				if (systemText.includes('ch0002') || allText.includes('ch0002')) {
					writeSseText(
						res,
						[
							'scene 晨光庭院',
							'source p0001-p0002',
							'',
							': 清晨的阳光洒满庭院，风吹过古老的钟楼。 #0001',
							'alice: “我们出发吧。” #0002',
						].join('\n'),
					)
					return
				}
				writeSseText(
					res,
					[
						'scene 雨夜走廊',
						'source p0001-p0002',
						'',
						': 夜色沉沉，细雨敲打着旧校舍的玻璃窗。 #0001',
						'alice: “你终于来了。” #0002',
					].join('\n'),
				)
				return
			}

			writeSseText(res, '已完成当前处理。')
			return
		}
		sendJson(res, 404, { error: { message: 'Not found' } })
	})

	await new Promise<void>((resolve) => {
		server.listen(0, '127.0.0.1', () => resolve())
	})
	const address = server.address()
	if (!address || typeof address === 'string') {
		throw new Error('Failed to bind offline mock server')
	}

	return {
		port: address.port,
		baseUrl: `http://127.0.0.1:${address.port}`,
		requests,
		holdNextImages(hold: boolean) {
			holdImages = hold
		},
		waitForHeldImage(timeoutMs = 20_000) {
			if (heldReleases.length > 0) return Promise.resolve()
			return new Promise<void>((resolve, reject) => {
				const timer = setTimeout(() => {
					const idx = heldWaiters.indexOf(onHeld)
					if (idx >= 0) heldWaiters.splice(idx, 1)
					reject(new Error('Timed out waiting for held image request'))
				}, timeoutMs)
				const onHeld = () => {
					clearTimeout(timer)
					resolve()
				}
				heldWaiters.push(onHeld)
			})
		},
		releaseHeldImages() {
			holdImages = false
			for (const release of heldReleases.splice(0, heldReleases.length)) {
				release()
			}
		},
		getHeldImageCount() {
			return heldReleases.length
		},
		getAbortedRequestCount() {
			return abortedCount
		},
		async close() {
			for (const release of heldReleases.splice(0, heldReleases.length)) {
				release()
			}
			await new Promise<void>((resolve, reject) => {
				server.close((err) => (err ? reject(err) : resolve()))
			})
		},
	}
}
