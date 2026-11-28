import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { picture } from './cassettes/m1b-art/fixture'
import {
	isDigestRequest,
	isPreviewSegmentRequest,
	kernelRequestText,
	kernelSse,
} from './kernel-sse'

export const chapters = [
	[
		'暮色压低了河面，阿妲把纸船轻轻放进水中。',
		'纸船穿过桥洞，阿妲沿着石阶追赶。',
	],
	['街灯在雨中亮起，阿妲在桥边停下。', '卖灯人递来一盏小灯，阿妲道谢。'],
	['阿妲举灯照路，看见纸船搁在芦苇旁。', '她拨开芦苇，纸船又开始随水漂流。'],
	['天色渐亮，纸船缓缓驶入开阔的河湾。', '阿妲收起小灯，沿着河岸向家走去。'],
]

export const chapterIds = chapters.map((_, i) => `ch000${i + 1}`)
export const book = chapters
	.map((lines, i) => `第${'一二三四'[i]}章 河边手记\n${lines.join('\n\n')}`)
	.join('\n')

type Operation =
	| 'preview'
	| 'synthesis'
	| 'visual'
	| 'write'
	| 'review'
	| 'stage'
	| 'painter'
	| 'image'
	| 'quality'
	| 'window-fill'

export type Admission = {
	operation: Operation
	chapter: number
	tokens: number | null
	images: number | null
	fault?: Fault
	requestKey: string
	outputCap?: number
	imageAllowance?: number
	desensitized: boolean
	visualBrief?: string
	stagingRepair?: string
}

export type Fault =
	| 'malformed'
	| 'invalid-id'
	| 'reversed-staging-range'
	| 'over-budget'
	| 'staging-503'
	| 'writing-503'
	| 'missing-usage'
	| 'truncated'
	| 'rate-limit'
	| 'drawing-rate-limit'
	| 'drawing-image-missing-usage'
	| 'drawing-technical-rejection'
	| 'drawing-framing-exhausted'
	| 'drawing-moderation'
	| 'painter-reasoning'
	| 'painter-reasoning-exhausted'
	| 'audit-reasoning'
	| 'review-rate-limit'
	| 'review-raised-cap-rate-limit'
	| 'review-reasoning'
	| 'image-failure'
	| 'image-null'
	| 'image-invalid-json'
	| 'image-overdelivery'
	| 'concurrent-sunburst'
	| 'download-failure'
	| 'download-body-failure'
	| 'soft-stop'

const endpoint = 'https://relay.invalid'

function completion(
	content: unknown,
	tokens: number | null,
	finish = 'stop',
	tool?: string,
	reasoning = false,
) {
	const text = typeof content === 'string' ? content : JSON.stringify(content)
	const delta = tool
		? {
				tool_calls: [
					{
						index: 0,
						id: 'submit',
						type: 'function',
						function: { name: tool, arguments: text },
					},
				],
			}
		: reasoning
			? { reasoning_content: text }
			: { content: text }
	const frames = [
		{
			choices: [
				{
					index: 0,
					delta: { role: 'assistant', ...delta },
					finish_reason: null,
				},
			],
		},
		{
			choices: [
				{ index: 0, delta: {}, finish_reason: tool ? 'tool_calls' : finish },
			],
		},
		...(tokens === null
			? []
			: [
					{
						choices: [],
						usage: {
							prompt_tokens: tokens - 200,
							completion_tokens: 200,
							total_tokens: tokens,
						},
					},
				]),
	]
	return new Response(
		frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') +
			'data: [DONE]\n\n',
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

export function fakeRelay(
	faults: readonly Fault[],
	privateStaging = false,
	beforeWriting?: (chapter: number) => Promise<void> | undefined,
	beforeImageReply?: (chapter: number) => Promise<void> | undefined,
	onAdmission?: (admission: Admission) => void,
	beforeAuditReply?: (request: Request) => Promise<void> | undefined,
	reuseEditInput = false,
) {
	const pending = new Set(faults)
	const admissions: Admission[] = []
	const imageBytes = new Map<string, Buffer>()
	const downloadAttempts = new Map<number, number>()
	let downloads = 0
	let currentChapter = 0
	let rejectedCandidates = 0
	let clippedPortraits = 0
	// The character's bible id is deterministic but not readable: synthesis
	// mints `new-character-<slug>` for entities the previews discover in a
	// Chinese source. The card request context carries it (`Entity: <name>
	// (character, id <id>)`), and staging directives must use the exact id —
	// asset ids are `<character>/<costume>/<expression>` and the painter
	// resolves the costume description through the first segment.
	let characterEntityId = ''
	// Chapter-step transport faults (write/review/stage 429/503) must hold through
	// pi-ai's two header-stage retries inside each stream plus the scheduler's
	// two transient step retries on top — three whole streams of three requests
	// each — so the chapter blocks and the eventual success is a
	// consumer-visible explicit retry. Usage-free successes instead reject the
	// replay checkpoint inside the same stream (no scheduler retry), so
	// `missing-usage` holds through only pi-ai's retries: three hits exhaust
	// the first step attempt and the consumer-visible pause follows. The
	// drawing audit verifies the scheduler's in-band recovery: one stream of
	// three transport attempts fails the draw step once, and the automatic
	// second scheduler attempt then succeeds against a cleared fault.
	// `image-failure` is a generation-level 503: the SDK retries it twice
	// inside the same render call (three hits), after which the failure is
	// consumer-visible exactly as before — the pipeline does not add another
	// generation attempt on top of a do-not-regenerate network failure.
	const outageHits = (fault: Fault) =>
		fault === 'drawing-rate-limit' ||
		fault === 'review-raised-cap-rate-limit' ||
		fault === 'missing-usage' ||
		fault === 'image-failure'
			? 3
			: 9
	const transientHits = new Map<Fault, number>()
	const consume = (fault: Fault) => {
		const hits = (transientHits.get(fault) ?? 0) + 1
		if (hits < outageHits(fault)) {
			transientHits.set(fault, hits)
			return true
		}
		transientHits.delete(fault)
		return pending.delete(fault)
	}
	// Fidelity reviews every scene of a chapter in turn, so a scene-scoped
	// review fault must only fire inside the retry chain of its first hit:
	// later scenes and later chapters are reviewed through separate requests
	// that are not the outage the scenario injects. The fault is armed once it
	// starts firing and is dropped as soon as the chain is exhausted; a scene
	// that did not match while the chain was live (or matches only after the
	// chain ended) is never faulted.
	const reviewFaultArmed = new Set<Fault>()

	const fetch: typeof globalThis.fetch = async (input, init) => {
		const request = new Request(input, init)
		const url = new URL(request.url)
		assert.equal(url.origin, endpoint)
		if (request.method === 'GET') {
			const bytes = imageBytes.get(url.pathname)
			assert.ok(bytes, 'Requested unknown fixture image')
			downloads++
			const index = Number(/(\d+)\.png$/.exec(url.pathname)?.[1]) - 1
			downloadAttempts.set(index, (downloadAttempts.get(index) ?? 0) + 1)
			if (currentChapter && pending.delete('download-failure')) {
				admissions[index].fault = 'download-failure'
				return new Response(null, { status: 503 })
			}
			if (
				currentChapter &&
				downloadAttempts.get(index) === 1 &&
				pending.delete('download-body-failure')
			) {
				admissions[index].fault = 'download-body-failure'
				let sent = false
				return new Response(
					new ReadableStream({
						pull(controller) {
							if (sent) controller.error(new Error('Image stream interrupted'))
							else {
								sent = true
								controller.enqueue(Uint8Array.from(bytes.subarray(0, 8)))
							}
						},
					}),
					{ headers: { 'content-type': 'image/png' } },
				)
			}
			return new Response(Uint8Array.from(bytes), {
				headers: { 'content-type': 'image/png' },
			})
		}
		assert.equal(request.method, 'POST')
		const image = /^\/v1\/images\/(generations|edits)$/.test(url.pathname)
		assert.ok(
			image || url.pathname === '/v1/chat/completions',
			'Unknown fixture route',
		)
		const form = request.headers.get('content-type')?.startsWith('multipart/')
			? await request.formData()
			: undefined
		const body = form ? Object.fromEntries(form) : await request.json()
		const messages: string[] = (body.messages ?? []).map(
			({ content }: { content: string | { text?: string }[] }) =>
				typeof content === 'string'
					? content
					: content.map((part) => part.text ?? '').join(''),
		)
		const prompt =
			messages.find((line) =>
				/^(Write a visual novel adaptation|You are the art director|Write only visible content|Visually audit|Preview fiction|Summarize volume)/.test(
					line,
				),
			) ?? messages.join('\n')
		const tools: string[] = (body.tools ?? []).map(
			({ function: spec }: { function: { name: string } }) => spec.name,
		)
		const operation: Operation =
			body.model === 'offline-window-fill'
				? 'window-fill'
				: image
					? 'image'
					: tools.includes('submit_quality')
						? 'quality'
						: tools.includes('submit_review')
							? 'review'
							: isPreviewSegmentRequest(body) || isDigestRequest(body)
								? 'preview'
								: prompt.startsWith('Write a visual novel adaptation')
									? 'write'
									: prompt.startsWith('You are the art director')
										? 'stage'
										: prompt.startsWith('Write only visible content')
											? 'painter'
											: prompt.startsWith('Visually audit')
												? 'visual'
												: 'synthesis'
		const source = prompt.split('Source paragraphs:').at(-1) ?? ''
		const paragraphs = [...source.matchAll(/^p(\d{4}): (.+)$/gm)]
		if (operation === 'write') {
			const chapter =
				chapters.findIndex((lines) =>
					lines.some((line) => paragraphs.some(([, , text]) => line === text)),
				) + 1
			assert.ok(chapter, 'Writing prompt did not cite a fixture chapter')
			if (beforeWriting) await beforeWriting(chapter)
			currentChapter = chapter
		}
		const scenes = [...prompt.matchAll(/^(\d+): scene 河灯-(\d+)-(\d+)$/gm)]
		const repair = prompt.includes('\nRepair the ')
		const outputCap = body.max_completion_tokens ?? body.max_tokens
		const imageAllowance =
			operation === 'stage'
				? /Hard limit for this whole chapter: (\d+) new provider images/.exec(
						prompt,
					)?.[1]
				: undefined
		const previous = admissions.at(-1)
		const reviewDenials: Fault[] = [
			'review-rate-limit',
			'review-raised-cap-rate-limit',
		]
		const fault = faults.find(
			(candidate) =>
				pending.has(candidate) &&
				((candidate === 'writing-503' &&
					operation === 'write' &&
					paragraphs.length === 1 &&
					paragraphs[0]?.[1] === '0002') ||
					(candidate === 'staging-503' &&
						operation === 'stage' &&
						scenes[0]?.[3] === '2') ||
					(candidate === 'missing-usage' && operation === 'stage') ||
					(candidate === 'truncated' && operation === 'stage') ||
					(candidate === 'rate-limit' && operation === 'write') ||
					(candidate === 'drawing-rate-limit' &&
						operation === 'visual' &&
						currentChapter > 0) ||
					(candidate === 'drawing-moderation' &&
						operation === 'visual' &&
						currentChapter > 0) ||
					(candidate === 'painter-reasoning' &&
						operation === 'painter' &&
						outputCap === 1024 &&
						currentChapter === 1 &&
						admissions.some(
							({ chapter, operation }) =>
								chapter === 1 && operation === 'visual',
						)) ||
					(candidate === 'painter-reasoning-exhausted' &&
						operation === 'painter' &&
						outputCap === 2048 &&
						previous?.fault === 'painter-reasoning') ||
					(candidate === 'audit-reasoning' &&
						operation === 'visual' &&
						currentChapter === 1) ||
					(candidate === 'review-rate-limit' &&
						operation === 'review' &&
						prompt.includes('scene 河灯-1-2') &&
						(!reviewFaultArmed.has(candidate) ||
							!reviewDenials.some(
								(denial) =>
									denial !== candidate &&
									admissions.some((row) => row.fault === denial),
							))) ||
					(candidate === 'review-raised-cap-rate-limit' &&
						operation === 'review' &&
						prompt.includes('scene 河灯-1-1') &&
						Number(outputCap) > 3000 &&
						(!reviewFaultArmed.has(candidate) ||
							!reviewDenials.some(
								(denial) =>
									denial !== candidate &&
									admissions.some((row) => row.fault === denial),
							))) ||
					(candidate === 'review-reasoning' &&
						operation === 'review' &&
						prompt.includes('scene 河灯-1-1') &&
						!admissions.some(
							(row) =>
								row.operation === 'review' &&
								row.chapter === 1 &&
								row.tokens !== null &&
								!row.fault,
						)) ||
					(candidate === 'drawing-framing-exhausted' &&
						operation === 'image' &&
						body.background === 'transparent' &&
						String(body.prompt).includes('fixture-framing-portrait')) ||
					([
						'image-failure',
						'image-null',
						'image-invalid-json',
						'image-overdelivery',
						'drawing-image-missing-usage',
						'drawing-technical-rejection',
					].includes(candidate) &&
						operation === 'image' &&
						currentChapter > 0) ||
					(candidate === 'concurrent-sunburst' &&
						operation === 'stage' &&
						scenes[0]?.[2] === '1') ||
					(candidate === 'invalid-id' && operation === 'stage' && !repair) ||
					(candidate === 'reversed-staging-range' &&
						operation === 'stage' &&
						!repair) ||
					(['malformed', 'over-budget'].includes(candidate) &&
						operation === 'stage')),
		)
		if (
			fault &&
			(fault !== 'drawing-technical-rejection' || ++rejectedCandidates === 2) &&
			(fault !== 'drawing-framing-exhausted' || ++clippedPortraits === 4)
		) {
			if (reviewDenials.includes(fault)) reviewFaultArmed.add(fault)
			if (
				fault === 'missing-usage' ||
				[
					'staging-503',
					'writing-503',
					'rate-limit',
					'drawing-rate-limit',
					'review-rate-limit',
					'review-raised-cap-rate-limit',
					'image-failure',
				].includes(fault)
			)
				consume(fault)
			else pending.delete(fault)
		}
		const status =
			fault === 'rate-limit' ||
			fault === 'drawing-rate-limit' ||
			fault === 'review-rate-limit' ||
			fault === 'review-raised-cap-rate-limit'
				? 429
				: fault === 'drawing-moderation'
					? 400
					: fault === 'staging-503' ||
							fault === 'writing-503' ||
							fault === 'image-failure'
						? 503
						: 200
		const tokens =
			status !== 200 ||
			fault === 'missing-usage' ||
			fault === 'drawing-image-missing-usage' ||
			fault === 'image-null' ||
			fault === 'image-invalid-json'
				? null
				: operation === 'window-fill'
					? Number(body.max_tokens)
					: image
						? fault === 'image-overdelivery'
							? 30_509
							: 700
						: 2_000
		const images =
			fault === 'drawing-image-missing-usage'
				? 1
				: tokens === null
					? null
					: fault === 'image-overdelivery'
						? 3
						: Number(image)
		if (fault === 'image-overdelivery') assert.equal(Number(body.n), 1)
		const attributedChapter = /(?:scene 河灯-|fixture-(?:bank|cg)-)(\d+)/.exec(
			String(image ? body.prompt : prompt),
		)?.[1]
		const chapter = attributedChapter
			? Number(attributedChapter)
			: currentChapter
		const index = admissions.length + 1
		const admission = {
			operation,
			chapter,
			tokens,
			images,
			fault,
			outputCap,
			stagingRepair: /^Repair the staging patch and manifest: (.+)$/m.exec(
				prompt,
			)?.[1],
			desensitized: prompt.includes(
				'Keep the adaptation non-graphic. Use implication instead of explicit detail.',
			),
			visualBrief:
				operation === 'visual'
					? /(?:Original image brief \(verify independently of the painter's rewrite\)|Adapted image brief): ([^\n]+)/.exec(
							prompt,
						)?.[1]
					: undefined,
			imageAllowance:
				imageAllowance === undefined ? undefined : Number(imageAllowance),
			requestKey: createHash('sha256')
				.update(
					JSON.stringify(
						image ? [body.prompt, body.size] : [messages, outputCap],
					),
				)
				.digest('hex'),
		}
		admissions.push(admission)
		onAdmission?.(admission)
		try {
			if (status === 200 && operation === 'visual' && chapter > 0)
				await beforeAuditReply?.(request)
		} catch (error) {
			admission.tokens = admission.images = null
			throw error
		}
		if (status !== 200)
			return Response.json(
				{
					error: {
						message:
							fault === 'drawing-moderation'
								? 'Content moderation'
								: 'Offline fault',
					},
				},
				{ status },
			)
		if (fault === 'image-null') return Response.json(null)
		if (fault === 'image-invalid-json')
			return new Response('{', {
				headers: { 'content-type': 'application/json' },
			})
		if (image) {
			await beforeImageReply?.(chapter)
			const path = `/v1/download/${index}.png`
			const [width, height] = String(body.size).split('x').map(Number)
			const reference = form?.get('image[]') ?? form?.get('image')
			imageBytes.set(
				path,
				fault === 'drawing-technical-rejection'
					? Buffer.from('Undecodable candidate')
					: reuseEditInput && reference instanceof File
						? Buffer.from(await reference.arrayBuffer())
						: await picture(
								width,
								height,
								body.background === 'transparent',
								fault === 'drawing-framing-exhausted',
							),
			)
			return Response.json({
				data: Array.from({ length: images ?? 0 }, (_, i) => ({
					url: i ? `${endpoint}${path}?variant=${i}` : endpoint + path,
				})),
				...(tokens !== null && { usage: { total_tokens: tokens } }),
			})
		}
		const reply = (content: unknown, finish = 'stop', tool?: string) =>
			completion(content, tokens, finish, tool)
		if (operation === 'window-fill')
			return Response.json({ usage: { total_tokens: tokens } })
		if (operation === 'quality')
			return reply(
				{
					score: { fidelity: 4, consistency: 4, foreshadowing: 3, staging: 4 },
					reasons: ['The cited source event is retained.'],
					failedChecks: [],
				},
				'stop',
				'submit_quality',
			)
		if (operation === 'review') {
			return fault === 'review-reasoning'
				? completion(
						'Considering the cited source.',
						tokens,
						'length',
						undefined,
						true,
					)
				: reply({ issues: [] }, 'stop', 'submit_review')
		}
		if (operation === 'visual')
			return fault === 'audit-reasoning'
				? completion(
						'Checking the candidate.',
						tokens,
						'length',
						undefined,
						true,
					)
				: reply({ pass: true, failedChecks: [], feedback: '' })
		if (operation === 'painter')
			return fault === 'painter-reasoning' ||
				fault === 'painter-reasoning-exhausted'
				? completion(
						'Considering the drawing brief.',
						tokens,
						'length',
						undefined,
						true,
					)
				: reply({
						content: `A lantern on a quiet stone bridge at dusk. ${/fixture-(?:(?:bank|cg)-[\d-]+|framing-portrait)/.exec(prompt)?.[0] ?? ''}`,
					})
		if (operation === 'preview') {
			// No fault targets preview or digest, so admissions always carry the
			// flat text tokens here; the SSE usage must match the admission row.
			const usage = {
				prompt_tokens: (tokens ?? 2000) - 200,
				completion_tokens: 200,
				total_tokens: tokens ?? 2000,
			}
			if (isDigestRequest(body))
				return kernelSse(
					'submit_digest',
					{ summary: 'The paper boat follows the river.' },
					usage,
				)
			const segText = kernelRequestText(body)
			const evidenceOf = (needle: string) =>
				[...segText.matchAll(/\[p(\d{4})\] ([^\n[]+)/g)]
					.filter((match) => match[2].includes(needle))
					.map((match) => `p${match[1]}`)
			return kernelSse(
				'submit_preview',
				{
					summary: 'A paper boat drifts beneath a bridge.',
					characters: segText.includes('阿妲')
						? [
								{
									name: '阿妲',
									aliases: [],
									description: 'The girl chasing the paper boat.',
									evidence: evidenceOf('阿妲').slice(0, 2),
								},
							]
						: [],
					locations: segText.includes('桥')
						? [
								{
									name: '石桥',
									aliases: [],
									description: 'The stone bridge over the river.',
									evidence: evidenceOf('桥').slice(0, 2),
								},
							]
						: [],
					timelineNotes: [],
					foreshadowingHints: [],
				},
				usage,
			)
		}

		if (operation === 'synthesis') {
			// Synthesis replies must settle with the same flat usage the
			// admission row carries, or the spend ledger disagrees with the
			// relay's own accounting.
			const synthesisUsage = {
				prompt_tokens: (tokens ?? 2000) - 200,
				completion_tokens: 200,
				total_tokens: tokens ?? 2000,
			}
			if (tools.includes('submit_entity_card')) {
				const name = /^Entity: (.+) \(/m.exec(prompt)?.[1] ?? ''
				assert.ok(name, 'entity card request carries the entity line')
				const cardId = /^Entity: .+ \(character, id ([\w-]+)\)$/m.exec(
					prompt,
				)?.[1]
				if (cardId) characterEntityId = cardId
				const chapterIdsInPrompt = [
					...new Set(
						[...prompt.matchAll(/^(ch\d{4})/gm)].map((match) => match[1]),
					),
				]
				return kernelSse(
					'submit_entity_card',
					{
						aliases: [],
						description: `${name} appears in this volume.`,
						evidence: [
							{
								chapterId: chapterIdsInPrompt[0] ?? 'ch0001',
								paragraphId: 'p0001',
							},
						],
						relations: [],
						// Characters dress for the art gate: the card carries the one
						// attire the volume shows, so candidates generate for it.
						...(prompt.includes('(character,')
							? {
									visual: {
										anchors: [],
										costumes: [
											{ id: 'uniform', description: 'The everyday clothes.' },
										],
									},
								}
							: {}),
					},
					synthesisUsage,
				)
			}
			if (tools.includes('submit_importance_verdicts')) {
				const section = prompt.split('Borderline candidates:\n')[1] ?? ''
				const candidates = [...section.matchAll(/^([\w-]+) \(\w+,/gm)].map(
					(match) => match[1],
				)
				return kernelSse(
					'submit_importance_verdicts',
					{
						verdicts: candidates.map((id) => ({
							id,
							keep: true,
							reason: 'cast',
						})),
					},
					synthesisUsage,
				)
			}
			if (tools.includes('submit_volume_arcs')) {
				const chapterIdsInPrompt = [
					...new Set(
						[...prompt.matchAll(/^(ch\d{4})/gm)].map((match) => match[1]),
					),
				]
				const volumeChapters = chapterIds.filter((chapterId) =>
					chapterIdsInPrompt.includes(chapterId),
				)
				const arcChapters = volumeChapters.length ? volumeChapters : ['ch0001']
				return kernelSse(
					'submit_volume_arcs',
					{
						arcs: [
							{
								id: 'paper-boat',
								title: 'The paper boat',
								summary: 'A small river journey lit by lanterns.',
								firstChapterId: arcChapters[0],
								lastChapterId: arcChapters[arcChapters.length - 1],
							},
						],
						timeline: arcChapters.map((chapterId) => ({
							id: `event_${chapterId}`,
							chapterId,
							event: 'The boat drifts farther.',
						})),
						foreshadowing: [],
						glossary: [],
					},
					synthesisUsage,
				)
			}
			throw new Error(
				`Unexpected synthesis request; tools: ${tools.join(',') || '(none)'}`,
			)
		}
		if (
			operation === 'write' &&
			pending.has('writing-503') &&
			paragraphs.length > 1
		)
			return reply('scene', 'length')
		if (operation === 'write')
			return reply(
				paragraphs
					.map(
						([, id, text]) =>
							`scene 河灯-${currentChapter}-${Number(id)}\nsource p${id}\n\n: ${text}`,
					)
					.join('\n\n'),
			)
		if (fault === 'malformed' || fault === 'truncated')
			return reply('{', fault === 'truncated' ? 'length' : 'stop')
		if (fault === 'reversed-staging-range')
			return reply({ patch: 'PUT 4.=3:\n@bg room/day', items: [], merges: {} })
		if (privateStaging) return reply({ patch: '', items: [], merges: {} })
		const surplus =
			fault === 'over-budget' ||
			(repair && prompt.includes('new provider images; budget is'))
		const cgCount = fault === 'concurrent-sunburst' ? 9 : surplus ? 13 : 0
		const cgs = cgCount
			? Array.from(
					{ length: cgCount },
					(_, i) => `cg-lantern-${scenes[0]?.[2]}-${scenes[0]?.[3]}-${i}`,
				)
			: []
		assert.ok(
			scenes.length,
			'Stage prompt did not contain a numbered fixture scene',
		)
		const placements = scenes.map(([, line, chapter, scene]) => ({
			line: Number(line) + 3,
			bg: fault === 'invalid-id' ? 'room' : `bank-${chapter}-${scene}/day`,
		}))
		const framingPortrait =
			faults.includes('drawing-framing-exhausted') && scenes[0]?.[2] === '2'
		return reply({
			patch: placements
				.flatMap(({ line, bg }, i) => [
					`PUT <${line}:`,
					`@bg ${bg}`,
					`@show ${characterEntityId}/${framingPortrait ? 'coat' : 'uniform'}/neutral center`,
					...(i === 0 ? cgs.map((id) => `@cg ${id}`) : []),
				])
				.join('\n'),
			items: [
				...(framingPortrait
					? [
							{
								id: `${characterEntityId}/coat/neutral`,
								kind: 'character',
								description:
									'Ada wearing her raincoat (fixture-framing-portrait).',
							},
						]
					: []),
				...placements.map(({ bg }) => ({
					id: bg,
					kind: 'location',
					description: `Stone steps above a lantern-lit river (${bg.replace('bank-', 'fixture-bank-')}).`,
				})),
				...cgs.map((id) => ({
					id,
					kind: 'cg',
					description: `A lantern reflected in water (${id.replace('cg-lantern-', 'fixture-cg-')}).`,
				})),
			],
			merges: {},
		})
	}
	return {
		fetch,
		admissions,
		pending,
		downloadAttempts,
		get downloads() {
			return downloads
		},
	}
}
