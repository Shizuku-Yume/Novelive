import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { expect } from 'vitest'
import { createCreatorRuntime } from '../../../packages/creator/src/app'
import { createAesGcmCipher } from '../../../packages/creator/src/config'
import type {
	Command,
	CommandInput,
	CommandOutput,
	CrewItem,
	DecisionRef,
	ProductionUsage,
} from '../../../packages/creator/src/contract'
import type { WriterPreset } from '../../../packages/creator/src/contract/writer'
import { bindDecision } from '../crew-decisions'
import type { RequestBody } from '../writer-runtime'

export function creator(
	dataDir: string,
	cipher = createAesGcmCipher(randomBytes(32)),
) {
	const host = createCreatorRuntime({
		generation: 1,
		dataDir,
		cipher,
		keychainAvailable: true,
	})
	const call = <K extends Command>(name: K, input: CommandInput<K>) =>
		host.registry.run(name, input, new AbortController().signal) as Promise<
			CommandOutput<K>
		>
	return {
		call,
		async [Symbol.asyncDispose]() {
			await host.shutdown()
		},
	}
}
export type Call = ReturnType<typeof creator>['call']
export const firstParagraph = '尊重原著人物的表达，保留场景中的声音和动作。'
export const preset: WriterPreset = {
	id: 'w2',
	name: '原文改编',
	writerSettings: {
		style: '清晰自然的中文。',
		constraints: '保持原段出处。',
		replacements: [
			{ find: '雨', replace: '雨声', flags: 'g' },
			{ find: '雨声', replace: '雨音', flags: 'g' },
		],
	},
	blocks: [
		{
			id: 'opening',
			name: '创作者首段',
			role: 'system',
			enabled: true,
			position: 'system_start',
			content: firstParagraph,
			source: 'custom',
		},
	],
}

export async function configure(
	call: Call,
	baseUrl: string,
	apiKey: string,
	models?: { fast?: string },
) {
	const providerId = 'w2'
	const ref = (modelId: string) => ({ providerId, modelId })
	const text = (id: string, contextWindow: number) => ({
		kind: 'text' as const,
		id,
		name: id,
		contextWindow,
		vision: true,
	})
	const main = 'devin-swe-2-1',
		writing = 'devin-swe-2',
		fast = models?.fast || 'deepseek-v4.1-flash',
		image = 'gpt-image-2.6-sunburst'
	const textModels = [
		text(main, 256000),
		text(writing, 65536),
		...(fast !== main && fast !== writing ? [text(fast, 1000000)] : []),
	]
	await call('config.update', {
		providers: [
			{
				id: providerId,
				name: 'W2',
				format: 'openai-completions',
				compat: 'auto',
				baseUrl,
				apiKey,
				models: [
					...textModels,
					{
						kind: 'image',
						id: image,
						name: image,
						quality: 'high',
						nativeMaxEdge: 1536,
						family: 'openai',
					},
				],
			},
		],
		assignments: {
			main: ref(main),
			visual: ref(main),
			fast: ref(fast),
			writing: ref(writing),
			image: ref(image),
		},
	})
	await call('writer.presets.save', { preset })
	await call('writer.presets.default', { id: preset.id })
}
export type Review = CrewItem & { decisionRef: DecisionRef }
export async function nextGate(call: Call, workId: string) {
	for (;;) {
		const queue = await call('crew.queue', {})
		const entry = queue.entries.find((e) => e.workId === workId)
		if (!entry) throw new Error('制作请求未入队。')
		if (queue.activeWorkId === null && !entry.eligible) {
			const { items } = await call('crew.items', { workId })
			const review = items.find((item): item is Review =>
				Boolean(item.decisionRef?.gateId),
			)
			if (!review)
				throw new Error(
					'制作停在非审阅节点：' +
						JSON.stringify([entry, items.map((i) => i.reason)]),
				)
			return review
		}
		await delay(25)
	}
}
export async function acceptVisual(call: Call, item: Review) {
	const { workId, itemId, decisionRef } = item
	const canvas = await call('canvas.get', { workId, itemId })
	const part = canvas.requiredParts?.find((p) => p.partId === item.partId)
	if (!part || !['style', 'outfit'].includes(part.kind))
		throw new Error('没有可确认的画风或造型。')
	expect(part.inspection).toBe('passed')
	const pick = part.candidates[0]
	if (part.kind === 'outfit') {
		expect(decisionRef.decisionKind).toBe('choose_outfit')
		expect(pick?.cachePath).toBeTruthy()
		expect(part.styleRef?.contentId).toBeTruthy()
		expect(part.target.contentRef).toBeUndefined()
	}
	const selection = pick
		? {
				assetId: pick.assetId,
				candidateId: pick.candidateId,
				...(part.styleRef ? { styleRef: part.styleRef } : {}),
			}
		: undefined
	const { receipt } = await call(
		'session.proposal.resolve',
		bindDecision(decisionRef, selection),
	)
	expect(receipt.writes).toContainEqual(
		expect.objectContaining({
			kind: 'asset',
			id: part.target.id,
			contentRef: expect.objectContaining({ contentId: expect.any(String) }),
		}),
	)
	return part
}

export async function published(call: Call, gate: Review) {
	const { workId, decisionRef } = gate
	expect(decisionRef.decisionKind).toBe('playtest')
	const { firstChapterId } = await call('workflow.outline.get', { workId })
	if (!firstChapterId) throw new Error('没有参与改编的首章。')
	const key = { workId, chapterId: firstChapterId }
	expect(decisionRef.target.chapterId).toBe(firstChapterId)
	const release = await call('workflow.publication', key)
	expect(release).toMatchObject({
		published: true,
		playable: true,
		publicationId: expect.any(String),
		missingRefs: [],
	})
	const player = await call('production.playerChapter', key)
	expect(player.publication).toEqual(release)
	expect(player.chapter.sceneIds.length).toBeGreaterThan(0)
	expect(player.script).toContain('scene ')
	return player
}

export type Sent = {
	requestKey: string
	model: string
	kind: 'text' | 'image'
	system?: string
	tools?: string[]
	temperature?: number
	topP?: number
}
export async function capture(req: Request): Promise<Sent> {
	const image = new URL(req.url).pathname.includes('/images/')
	const requestKey = req.headers.get(
		image ? 'x-client-request-id' : 'idempotency-key',
	)
	if (!requestKey) throw new Error('模型请求缺少请求身份。')
	if (image) {
		const model = req.headers.get('content-type')?.startsWith('multipart/')
			? (await req.clone().formData()).get('model')
			: (await req.clone().json()).model
		return { requestKey, kind: 'image', model: String(model) }
	}
	const body: RequestBody & { model: string } = await req.clone().json()
	return textDispatch(body, requestKey)
}
export function textDispatch(
	body: RequestBody & { model: string },
	requestKey: string,
): Sent {
	const system = body.messages[0].content
	return {
		requestKey,
		kind: 'text',
		model: body.model,
		system: typeof system === 'string' ? system : JSON.stringify(system),
		...(Object.hasOwn(body, 'tools')
			? { tools: body.tools?.map((t) => t.function.name) ?? [] }
			: {}),
		temperature: body.temperature,
		topP: body.top_p,
	}
}
export function checkRequests(sent: Sent[], records: ProductionUsage[]) {
	expect(sent.length).toBeGreaterThan(0)
	expect(new Set(sent.map((s) => s.requestKey)).size).toBe(sent.length)
	const charged = new Map(records.map((r) => [r.requestKey, r]))
	expect(records).toHaveLength(sent.length)
	for (const r of sent)
		expect(charged.get(r.requestKey)).toMatchObject({
			requestCount: 1,
			kind: r.kind,
			model: r.model,
		})
	const writer = sent.filter(
		(s) => charged.get(s.requestKey)?.role === 'writer',
	)
	checkWriter(writer, 'devin-swe-2')
	expect(sent.some((s) => s.kind === 'image')).toBe(true)
}
export function checkWriter(writer: Sent[], model: string) {
	const prep = writer.filter((s) =>
		s.system?.includes('# 编剧备料（Writer notes）'),
	)
	const pens = writer.filter((s) => s.system?.includes('# 编剧（Writer）'))
	expect(prep.length).toBeGreaterThan(0)
	expect(pens.length).toBeGreaterThan(0)
	expect(writer.indexOf(prep[0])).toBeLessThan(writer.indexOf(pens[0]))
	const children = writer.filter((s) => s.system?.includes('同职务只读子助手'))
	expect(prep.length + pens.length + children.length).toBe(writer.length)
	const readOnly = new Set([
		'crew_delegate',
		'source_read',
		'source_search',
		'bible_read',
		'bible_search',
		'script_read_chapter',
		'script_read_context',
		'script_search',
		'rules_list',
		'writer_config_read',
	])
	for (const r of children) {
		expect(r.tools).not.toContain('crew_delegate')
		expect(r.tools?.every((tool) => readOnly.has(tool))).toBe(true)
	}
	readOnly.add('craft_read')
	for (const r of prep) {
		expect(r.tools).toContain('source_read')
		expect(r.tools?.every((t) => readOnly.has(t))).toBe(true)
	}
	for (const r of pens) {
		expect(r).not.toHaveProperty('tools')
		expect(r.system?.startsWith(firstParagraph)).toBe(true)
		expect(r).toMatchObject({ temperature: undefined, topP: undefined, model })
	}
}
