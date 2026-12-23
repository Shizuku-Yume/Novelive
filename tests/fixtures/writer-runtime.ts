import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, vi } from 'vitest'
import { createCreatorRuntime } from '../../packages/creator/src/app'
import type {
	Command,
	CommandInput,
	CommandOutput,
	EventEnvelope,
} from '../../packages/creator/src/contract'
import {
	isProducerUpdate,
	makeProject,
	noChapterModel,
	prepareVisualResult,
	producerUpdateSse,
	volumeId,
} from './crew-decisions'
import { textSse } from './kernel-sse'
import { createTestCipher } from './test-cipher'
import { workA as workId } from './work-packages/series'

export const draft = 'scene 雨夜\nsource p0001-p0001\n\n: 雨中，雨声。 #aaaa'
export const notes = '笔记 p0001：雨中庭院。'
export type RequestBody = {
	model?: string
	messages: { role: string; content: unknown }[]
	tools?: { function: { name: string } }[]
	temperature?: number
	top_p?: number
	max_tokens?: number
	max_completion_tokens?: number
}
export type Recording = { body: RequestBody; key?: string; path: string }
export const writerReply = (request: Recording) => {
	const system = JSON.stringify(request.body.messages[0])
	return textSse(
		system.includes('Writer notes')
			? notes
			: system.includes('Archivist')
				? '已核对原文'
				: draft,
	)
}
async function host(root: string, url: string) {
	const dataDir = join(root, 'app')
	await mkdir(root, { recursive: true })
	const project = await makeProject(join(root, 'book'), workId, 1)
	await mkdir(join(dataDir, 'projects'), { recursive: true })
	await writeFile(join(dataDir, 'projects', workId), project.root + '\n庭院')
	const events: EventEnvelope['event'][] = []
	const runtime = createCreatorRuntime({
		dataDir,
		generation: 1,
		cipher: createTestCipher(),
		keychainAvailable: true,
	})
	runtime.attachEventSink((frame) => {
		if (frame.type === 'event') events.push(frame.envelope.event)
	})
	const call = <K extends Command>(
		name: K,
		input: CommandInput<K>,
		signal = new AbortController().signal,
	) => runtime.registry.run(name, input, signal) as Promise<CommandOutput<K>>
	const baseUrl = url + '/v1'
	await call('config.update', {
		models: {
			fast: {
				baseUrl,
				apiKey: 'offline-only',
				format: 'openai-completions',
				compat: 'openai',
				model: 'offline-text',
				contextWindow: 128000,
				maxOutputTokens: 4096,
			},
			main: { inheritFast: true, model: 'offline-text', contextWindow: 128000 },
			writing: {
				inheritFast: true,
				model: 'offline-text',
				contextWindow: 128000,
			},
			visual: {
				inheritFast: true,
				model: 'offline-text',
				contextWindow: 128000,
			},
			image: {
				baseUrl,
				apiKey: 'offline-only',
				model: 'offline-image',
				nativeMaxEdge: 1536,
				quality: 'medium',
				family: 'openai',
				postProcess: 'off',
			},
		},
	})
	const configure = async (
		options: {
			paint?: boolean
			review?: boolean
			gate?: boolean
			outline?: boolean
		} = {},
	) => {
		await prepareVisualResult({ project, workId, volumeId })
		await call('workflow.applyPreset', { workId, preset: 'full_auto' })
		await call('workflow.update', {
			workId,
			scopeKind: 'work',
			steps: [
				{
					stepId: 'outline',
					role: 'archivist',
					enabled: true,
					gate: options.outline ? 'manual' : 'auto',
				},
				{
					stepId: 'first_chapter_visual',
					role: 'painter',
					enabled: true,
					gate: 'auto',
				},
				{
					stepId: 'ch1_playtest',
					role: 'producer',
					enabled: true,
					gate: options.gate ? 'manual' : 'auto',
				},
				...noChapterModel.map((s) => ({
					...s,
					enabled:
						s.stepId === 'chapter_write' ||
						(s.stepId === 'chapter_paint' && Boolean(options.paint)) ||
						(s.stepId === 'chapter_review' && Boolean(options.review)),
				})),
				{
					stepId: 'chapter_inspect',
					role: 'art_supervisor',
					enabled: false,
					gate: 'auto',
				},
			],
		})
	}
	const start = async () => {
		await call('crew.start', { workId })
		await expect
			.poll(async () => (await call('crew.queue', {})).activeWorkId, {
				timeout: 12000,
			})
			.toBeNull()
		return (await call('crew.queue', {})).entries.find(
			(e) => e.workId === workId,
		)
	}
	return {
		project,
		dataDir,
		call,
		events,
		configure,
		start,
		async close() {
			await runtime.shutdown()
			project.close()
		},
	}
}

export async function recorded(
	run: (
		ctx: Awaited<ReturnType<typeof host>> & {
			requests: Recording[]
			mode: 'record' | 'strict'
		},
	) => Promise<void>,
	reply: (
		r: Recording,
		n: number,
	) => Response | Promise<Response> = writerReply,
) {
	const root = await mkdtemp(join(tmpdir(), 'nl-writer-'))
	const requests: Recording[] = []
	const failures: unknown[] = []
	let recording = true
	const server = createServer(async (req, res) => {
		try {
			const chunks: Buffer[] = []
			for await (const chunk of req) chunks.push(chunk)
			const path = req.url
			if (!path) throw new Error('录制请求缺少 HTTP 路径。')
			const body = path.includes('/images/')
				? { messages: [] }
				: JSON.parse(Buffer.concat(chunks).toString())
			const request = {
				path,
				body,
				key: String(
					req.headers['idempotency-key'] ??
						req.headers['x-client-request-id'] ??
						'',
				),
			}
			const update = isProducerUpdate(JSON.stringify(body))
			if (!recording && !update)
				throw new Error('严格回放意外访问了本地 HTTP 服务。')
			if (!update) requests.push(request)
			const response = update
				? await producerUpdateSse()
				: await reply(request, requests.length)
			res.writeHead(response.status, Object.fromEntries(response.headers))
			res.end(Buffer.from(await response.arrayBuffer()))
		} catch (error) {
			failures.push(error)
			res.writeHead(500)
			res.end('录制失败')
		}
	})
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
	try {
		const address = server.address()
		if (!address || typeof address === 'string')
			throw new Error('无法启动离线 HTTP 夹具。')
		vi.stubEnv('NL_CASSETTE_DIR', join(root, 'cassette'))
		vi.stubEnv('NL_REPLAY_REBIND_IDS', '1')
		for (const mode of ['record', 'strict'] as const) {
			recording = mode === 'record'
			vi.stubEnv('NL_REPLAY', mode)
			const ctx = await host(
				join(root, mode),
				'http://127.0.0.1:' + address.port,
			)
			try {
				await run({ ...ctx, requests, mode })
				expect(failures).toEqual([])
			} finally {
				await ctx.close()
			}
		}
		expect(requests.length).toBeGreaterThan(0)
	} finally {
		server.closeAllConnections()
		server.close()
		vi.unstubAllEnvs()
		await rm(root, { recursive: true, force: true })
	}
}
