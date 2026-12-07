#!/usr/bin/env node
// Synthetic mock relay for recording the M2 gate cassette. Never contacts a
// provider: it answers the chat completions and image endpoints in-process
// with deterministic content. See README.md for the recording workflow.
//
// Protocol:
//   GET  /__requests?since=N  → { requests: [{ seq, method, path, text, tools, kinds }] }
//   GET  /__count             → { count }
//   POST /v1/chat/completions → OpenAI SSE stream, dispatched on request content
//   POST /v1/images/generations, /v1/images/edits → synthetic PNG data

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { deflateSync } from 'node:zlib'

const port = Number(process.env.NL_RELAY_PORT)
if (!port) throw new Error('NL_RELAY_PORT is required')

// ---------------------------------------------------------------------------
// Minimal deterministic PNGs (valid files the image pipeline can decode).
// Content varies per seed so distinct generations hash differently.

function crc32(buf) {
	let table = crc32.table
	if (!table) {
		table = crc32.table = new Int32Array(256)
		for (let n = 0; n < 256; n++) {
			let c = n
			for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
			table[n] = c
		}
	}
	let c = -1
	for (const byte of buf) c = table[(c ^ byte) & 0xff] ^ (c >>> 8)
	return (c ^ -1) >>> 0
}

function chunk(type, data) {
	const out = Buffer.alloc(8 + data.length + 4)
	out.writeUInt32BE(data.length, 0)
	out.write(type, 4)
	data.copy(out, 8)
	out.writeUInt32BE(
		crc32(Buffer.concat([Buffer.from(type), data])),
		8 + data.length,
	)
	return out
}

function png(width, height, seed, transparent) {
	const w = Math.max(64, Math.min(2048, Math.round(width) || 64))
	const h = Math.max(64, Math.min(2048, Math.round(height) || 64))
	const depth = 8
	const colorType = transparent ? 6 : 2
	const ihdr = Buffer.alloc(13)
	ihdr.writeUInt32BE(w, 0)
	ihdr.writeUInt32BE(h, 4)
	ihdr[8] = depth
	ihdr[9] = colorType
	// Scanlines: filter byte + pixel data. The drawn subject is a solid
	// centered rectangle so the pipeline's framing checks pass: for
	// transparent portraits the subject must keep clear margins at the top,
	// left and right edges, and enough pixels must be fully transparent; for
	// opaque images the edges must concentrate inside the central safe area.
	const bpp = transparent ? 4 : 3
	const raw = Buffer.alloc(h * (1 + w * bpp))
	let seedByte = 0
	for (const c of String(seed)) seedByte = (seedByte + c.charCodeAt(0)) & 0xff
	const left = Math.floor(w * 0.25)
	const right = Math.ceil(w * 0.75)
	const top = Math.floor(h * 0.15)
	const bottom = Math.ceil(h * 0.95)
	const red = (seedByte * 5 + 40) & 0xff
	const green = (seedByte * 11 + 80) & 0xff
	const blue = (seedByte * 17 + 120) & 0xff
	for (let y = 0; y < h; y++) {
		const row = y * (1 + w * bpp)
		raw[row] = 0
		for (let x = 0; x < w; x++) {
			const p = row + 1 + x * bpp
			const inside = x >= left && x < right && y >= top && y < bottom
			if (transparent) {
				if (inside) {
					raw[p] = red
					raw[p + 1] = green
					raw[p + 2] = blue
					raw[p + 3] = 255
				}
				// outside stays fully transparent (all zero)
			} else {
				// uniform light background, solid subject in the safe area
				if (inside) {
					raw[p] = red
					raw[p + 1] = green
					raw[p + 2] = blue
				} else {
					raw[p] = 230
					raw[p + 1] = 228
					raw[p + 2] = 226
				}
			}
		}
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk('IHDR', ihdr),
		chunk('IDAT', deflateSync(raw)),
		chunk('IEND', Buffer.alloc(0)),
	])
}

// ---------------------------------------------------------------------------
// SSE helpers

function sse(events) {
	return `${events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('')}data: [DONE]\n\n`
}

function textStream(chunks) {
	return sse([
		...chunks.map((text, index) => ({
			choices: [
				{
					index: 0,
					delta: {
						...(index === 0 ? { role: 'assistant' } : {}),
						content: text,
					},
					finish_reason: null,
				},
			],
		})),
		{
			choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
			usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
		},
	])
}

function toolStream(id, name, args) {
	return sse([
		{
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						tool_calls: [
							{
								index: 0,
								id,
								type: 'function',
								function: { name, arguments: JSON.stringify(args) },
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{
			choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
			usage: { prompt_tokens: 120, completion_tokens: 40, total_tokens: 160 },
		},
	])
}
function toolTurnStream(content, id, name, args) {
	return sse([
		{
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						content,
						tool_calls: [
							{
								index: 0,
								id,
								type: 'function',
								function: { name, arguments: JSON.stringify(args) },
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{
			choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
			usage: { prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 },
		},
	])
}

// ---------------------------------------------------------------------------
// Request bookkeeping: every POST body is flattened into searchable text so
// the recorder driver can assert the expected flow order.

const requests = []

function flatten(content) {
	if (typeof content === 'string') return content
	if (!Array.isArray(content)) return ''
	return content
		.map((part) =>
			part && typeof part === 'object' && typeof part.text === 'string'
				? part.text
				: '',
		)
		.join('\n')
}

function toolNames(body) {
	return [
		...new Set(
			(body.messages ?? []).flatMap((message) =>
				(message.tool_calls ?? []).flatMap((call) =>
					call.function?.name ? [call.function.name] : [],
				),
			),
		),
	]
}

function systemText(body) {
	return flatten(
		(body.messages ?? []).find((message) => message.role === 'system')?.content,
	)
}

function lastUserText(body) {
	const message = (body.messages ?? []).findLast((m) => m.role === 'user')
	return flatten(message?.content)
}

function allText(body) {
	return (body.messages ?? []).map((m) => flatten(m.content)).join('\n')
}

// ---------------------------------------------------------------------------
// Synthetic content

const rewrittenScene = [
	'scene 纸船',
	'source p0001-p0001',
	'',
	'@show ada/uniform/neutral center',
	': 暮色里，一只纸船从桥下慢慢漂过。',
	': 桥下很安静。',
	': 远处传来笛声。',
].join('\n')

const chatRewrittenScene = [
	'scene 纸船',
	'source p0001-p0001',
	'',
	'@show ada/uniform/neutral center',
	': 暮色里，一只纸船缓缓漂过。',
	': 桥下很安静。',
	': 远处传来笛声。',
].join('\n')

// ---------------------------------------------------------------------------
// Dispatch

let _summaryCount = 0

function dispatchChat(body) {
	const system = systemText(body)
	const tools = toolNames(body)
	const lastUser = lastUserText(body)
	const everything = allText(body)
	const declaredTools = (body.tools ?? [])
		.map((tool) => tool.function?.name)
		.filter((name) => typeof name === 'string')
	const toolResults = (body.messages ?? []).filter(
		(message) => message.role === 'tool',
	).length

	// Kernel structured runs finish through their own submit tools.
	if (declaredTools.includes('submit_summary')) {
		_summaryCount++
		return toolStream('call_summary', 'submit_summary', {
			goals: ['Revise the paper-boat scene.'],
			decisions: [],
			preferences: [],
			proposals: [],
			referencedIds: [],
			openQuestions: [],
			lastActions: [],
		})
	}
	if (declaredTools.includes('submit_title')) {
		return toolStream('call_title', 'submit_title', { title: '纸船改写' })
	}
	if (declaredTools.includes('submit_rule_drafts')) {
		return toolStream('call_rules', 'submit_rule_drafts', { drafts: [] })
	}
	if (declaredTools.includes('submit_scene')) {
		const forChat = everything.includes('保留第二句及所有演出指令')
		const nvs = forChat ? chatRewrittenScene : rewrittenScene
		if (toolResults === 0)
			return toolTurnStream(
				'Rewriting the scene.',
				'call_fixture_0',
				'check_nvs',
				{
					nvs,
				},
			)
		return toolTurnStream(
			'The rewrite compiles; submitting.',
			'call_fixture_0',
			'submit_scene',
			{ nvs, proposedMarks: [] },
		)
	}
	if (declaredTools.includes('submit_ledger')) {
		return toolTurnStream(
			'Recording the chapter delta.',
			'call_fixture_0',
			'submit_ledger',
			{ facts: [], injuries: [], openThreads: [] },
		)
	}
	if (declaredTools.includes('submit_image_slots')) {
		return toolStream('call_fixture', 'submit_image_slots', {
			subject: '柔和的暮光照着 Ada。',
			pose: 'standing',
			camera: 'portrait framing',
			lighting: 'dusk light',
			mood: 'quiet',
		})
	}
	if (declaredTools.includes('submit_visual_audit')) {
		return toolStream('call_fixture', 'submit_visual_audit', {
			identity: 1,
			anchors: 1,
			description: 1,
			style: 1,
			artifacts: 1,
			styleItems: {
				lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
				skin: { pass: true, reason: '肤色与参考一致。' },
				shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
				fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
			},
			failedChecks: [],
			feedback: '',
		})
	}
	// Agent main loop: system prompt from chat.main asset.
	assert.ok(
		system.includes('You are Novelive Agent'),
		`unexpected system prompt: ${system.slice(0, 160)}`,
	)
	// Continuation after the proposal card resolves: the tool result is in
	// history and the user asked the agent to acknowledge.
	if (tools.includes('propose_rewrite_scene')) {
		return textStream(['已生成，请勾选差异'])
	}
	// First turn: the test asks for a text code block plus one
	// propose_rewrite_scene call with the current position ids.
	assert.ok(
		lastUser.includes('纸船与灯火'),
		`unexpected first turn: ${lastUser.slice(0, 160)}`,
	)
	return sse([
		{
			choices: [
				{
					index: 0,
					delta: {
						role: 'assistant',
						content: '```text\n纸船与灯火\n```',
					},
					finish_reason: null,
				},
			],
		},
		{
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{
								index: 0,
								id: 'call_rewrite_scene',
								type: 'function',
								function: {
									name: 'propose_rewrite_scene',
									arguments: JSON.stringify({
										chapterId: 'ch0001',
										sceneId: 'aabbccdd',
										instruction:
											'将第一句改为「暮色里，一只纸船缓缓漂过。」并在结尾增加「远处传来笛声。」保留第二句及所有演出指令',
										reason: '增加声音',
									}),
								},
							},
						],
					},
					finish_reason: null,
				},
			],
		},
		{
			choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
			usage: {
				prompt_tokens: 1206,
				completion_tokens: 566,
				total_tokens: 1772,
			},
		},
	])
}

function dispatchWriter(body) {
	const everything = allText(body)
	if (everything.includes('Rewrite this existing scene')) {
		// The chat-driven rewrite sees the scene with 慢慢 already applied and
		// must follow the proposal instruction: first line becomes the 缓缓
		// variant and a closing line is appended. The editor rewrite earlier in
		// the flow is replayed from the seeded m2-revisions cassette rows instead.
		const scene = everything.includes('慢慢漂过')
			? [
					'scene 纸船',
					'source p0001',
					'',
					'@show ada/uniform/neutral center',
					': 暮色里，一只纸船缓缓漂过。',
					': 桥下很安静。',
					': 远处传来笛声。',
				].join('\n')
			: rewrittenScene
		return textStream([scene])
	}
	if (
		everything.startsWith('Visually audit') ||
		everything.includes('Visually audit')
	) {
		return textStream([
			JSON.stringify({ pass: true, failedChecks: [], feedback: '' }),
		])
	}
	if (everything.includes('Write only visible content')) {
		return textStream([JSON.stringify({ content: '柔和的暮光照着 Ada。' })])
	}
	// Painter prompt rewrite for image generation.
	if (
		everything.includes('image prompt') ||
		everything.includes('Rewrite the image brief') ||
		everything.includes('painter')
	) {
		return textStream([JSON.stringify({ content: '柔和的暮光照着 Ada。' })])
	}
	throw new Error(`unmatched writer request: ${everything.slice(0, 200)}`)
}

let imageCount = 0
function imageBytes(body) {
	const [width, height] = String(body.size ?? '1024x1024')
		.split('x')
		.map(Number)
	const transparent = body.background === 'transparent'
	// The request sequence is deterministic, so a monotonic counter keeps every
	// generation distinct across runs without inventing randomness.
	const seed = `${imageCount++}:${body.prompt ?? 'image'}`
	return png(width || 1024, height || 1024, seed, transparent)
}

const server = createServer((req, res) => {
	const url = new URL(req.url ?? '/', `http://127.0.0.1:${port}`)
	const reply = (status, body, headers = {}) => {
		const data =
			typeof body === 'string' || Buffer.isBuffer(body)
				? body
				: JSON.stringify(body)
		res.writeHead(status, {
			'content-type': Buffer.isBuffer(body)
				? 'application/octet-stream'
				: 'application/json',
			...headers,
		})
		res.end(data)
	}
	if (req.method === 'GET' && url.pathname === '/__count') {
		reply(200, { count: requests.length })
		return
	}
	if (req.method === 'GET' && url.pathname === '/__requests') {
		const since = Number(url.searchParams.get('since') ?? 0)
		reply(200, { requests: requests.slice(since) })
		return
	}
	if (req.method !== 'POST') {
		reply(404, { error: 'not found' })
		return
	}
	const chunks = []
	req.on('data', (chunk) => chunks.push(chunk))
	req.on('end', () => {
		void (async () => {
			const raw = Buffer.concat(chunks)
			const contentType = req.headers['content-type'] ?? ''
			try {
				if (/^\/v1\/images\/(generations|edits)$/.test(url.pathname)) {
					let body
					if (contentType.startsWith('multipart/form-data')) {
						// Minimal multipart parse: pull text fields.
						const boundary = contentType.split('boundary=')[1]
						const text = raw.toString('binary')
						body = {}
						for (const part of text.split(`--${boundary}`)) {
							const match = /name="([^"]+)"\r?\n\r?\n([^\r]*)/.exec(part)
							if (match) body[match[1]] = match[2]
						}
					} else {
						body = JSON.parse(raw.toString('utf8'))
					}
					const bytes = imageBytes(body)
					requests.push({
						seq: requests.length,
						method: 'POST',
						path: url.pathname,
						text: String(body.prompt ?? ''),
						tools: [],
						kinds: ['image'],
					})
					reply(
						200,
						JSON.stringify({ data: [{ b64_json: bytes.toString('base64') }] }),
						{
							'content-type': 'application/json',
						},
					)
					return
				}
				assert.equal(url.pathname, '/v1/chat/completions')
				const body = JSON.parse(raw.toString('utf8'))
				const system = systemText(body)
				const kinds = []
				const declaredTools = (body.tools ?? [])
					.map((tool) => tool.function?.name)
					.filter((name) => typeof name === 'string')
				if (system.includes('You are Novelive Agent')) kinds.push('agent')
				else if (declaredTools.includes('submit_summary'))
					kinds.push('summarize')
				else if (declaredTools.length > 0) kinds.push('kernel')
				else kinds.push('writer')
				requests.push({
					seq: requests.length,
					method: 'POST',
					path: url.pathname,
					text: allText(body).slice(0, 4000),
					tools: toolNames(body),
					kinds,
				})
				const stream =
					kinds.includes('writer') && !kinds.includes('agent')
						? dispatchWriter(body)
						: dispatchChat(body)
				reply(200, stream, { 'content-type': 'text/event-stream' })
			} catch (error) {
				console.error('relay dispatch error:', error)
				reply(500, { error: { message: String(error?.message ?? error) } })
			}
		})().catch((error) => {
			console.error('relay fatal:', error)
			try {
				res.writeHead(500, { 'content-type': 'application/json' })
				res.end(JSON.stringify({ error: { message: String(error) } }))
			} catch {
				/* socket already closed */
			}
		})
	})
})

server.listen(port, '127.0.0.1', () => {
	console.log(`mock relay listening on 127.0.0.1:${port}`)
})
