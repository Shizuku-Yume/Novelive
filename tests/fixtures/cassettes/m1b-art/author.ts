import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout } from 'node:timers/promises'
import { Project } from '../../../../packages/creator/src/project'
import {
	kernelFinishTools,
	kernelRequestText,
	kernelSse,
} from '../../kernel-sse'
import {
	directorResult,
	directory,
	picture,
	projectSeed,
	runArt,
	runFailures,
} from './fixture'

/** Every audit check passes: all five scores at the top of the scale. */
function passingAudit() {
	return {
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
	}
}

/** Anchors far below the 0.5 pass threshold; every other check passes. */
function failingAudit(feedback: string) {
	return {
		identity: 1,
		anchors: 0.2,
		description: 1,
		style: 1,
		artifacts: 1,
		styleItems: {
			lineWeight: { pass: true, reason: '线条粗细与参考一致。' },
			skin: { pass: true, reason: '肤色与参考一致。' },
			shadowDepth: { pass: true, reason: '暗部深浅与参考一致。' },
			fragmentTexture: { pass: true, reason: '没有参考之外的碎纹理。' },
		},
		failedChecks: ['anchors'],
		feedback,
	}
}

function slotsFor(prompt: string, expression: boolean) {
	const moderated =
		prompt.includes('Keep the adaptation non-graphic') ||
		prompt.includes('收敛描写')
	const lighting = moderated ? '柔和的窗光照进房间。' : '窗光从中央照进来。'
	return {
		subject: expression ? 'Ada 的面部特写' : '画面主体',
		pose: expression ? 'none' : '自然的站姿',
		camera: '适中取景',
		lighting,
		mood: '安静',
		...(expression
			? {
					expressionCue: moderated
						? '双眉微微压低，眼神收敛，嘴唇轻抿'
						: '双眉压低、牙关紧咬',
				}
			: {}),
	}
}

// Synthetic tool-call SSE and images generated in-process; never contacts a provider.
const fetch: typeof globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	const url = new URL(request.url)
	assert.equal(url.origin, 'https://relay.invalid')
	if (url.pathname.startsWith('/v1/images/')) {
		const form = url.pathname.endsWith('/edits')
			? await request.formData()
			: undefined
		const body = form ? Object.fromEntries(form) : await request.json()
		assert.equal(body.quality, 'medium')
		const [width, height] = body.size.split('x').map(Number)
		const transparent = body.background === 'transparent'
		if (transparent) assert.equal(body.output_format, 'png')
		if (body.model === 'offline-art-unsupported')
			return Response.json(
				{
					error: {
						code: 'unsupported_parameter',
						message: 'size not supported',
					},
				},
				{ status: 400 },
			)
		if (body.model === 'offline-art-moderation')
			return Response.json(
				{ error: { code: 'moderation_blocked', message: 'moderation' } },
				{ status: 400 },
			)
		if (body.model === 'offline-art-bad-image')
			return Response.json({ data: [{ b64_json: 'bm90IGFuIGltYWdl' }] })
		if (body.prompt.includes('Edit only the brows, eyes and mouth')) {
			assert.ok(form)
			assert.equal(form.getAll('image[]').length, 1)
			assert.match(body.prompt, /pixel-aligned outside the face/)
			assert.doesNotMatch(body.prompt, /style references?/)
		} else if (body.prompt.includes('Edit only')) {
			assert.ok(form)
			// 工作台流程的画风格局：唯一一张创作者参考图在立绘/场景差分的
			// 参考序列里排第二（Image 1 是差分基准），确认点 1 时代的
			// 「Images 2–3 两张参考」随着 supplemental 一并消失。
			assert.match(body.prompt, /Image 2 is a style reference/)
			assert.match(body.prompt, /Image 1 is the .* base image/)
		}
		if (body.prompt.includes('previous costume base image')) {
			assert.match(
				body.prompt,
				/Image 2 is the ada\/uniform\/neutral previous costume base image/,
			)
			assert.match(body.prompt, /identity reference for the subject/)
			assert.match(body.prompt, /not the style reference’s pose or silhouette/)
		}
		if (
			body.prompt.includes('Draw a full scene') &&
			body.prompt.includes('Ada:')
		) {
			assert.ok(form)
			assert.match(
				body.prompt,
				/Image 2 is the ada\/uniform\/neutral costume base image/,
			)
			assert.match(body.prompt, /Image 3 is the room\/day location base image/)
			assert.match(body.prompt, /black hair, blue eyes, blue uniform/)
		}
		return Response.json({
			data: [
				{
					b64_json: (await picture(width, height, transparent)).toString(
						'base64',
					),
				},
			],
		})
	}
	assert.equal(url.pathname, '/v1/chat/completions')
	const body = await request.json()
	// Kernel-era callers talk through native tool calling: the finish tool is
	// declared in `tools` and the answer is a tool_calls delta — the director's
	// staging, the painter's image slots and the visual audit alike.
	const finishTools = kernelFinishTools(body)
	const prompt: string = kernelRequestText(body)
	if (finishTools.includes('submit_staging'))
		return kernelSse('submit_staging', directorResult)
	if (finishTools.includes('submit_image_slots'))
		return kernelSse(
			'submit_image_slots',
			slotsFor(prompt, prompt.includes('Image brief (expression):')),
		)
	if (finishTools.includes('submit_visual_audit'))
		return kernelSse(
			'submit_visual_audit',
			body.model === 'offline-art-visual-fail'
				? failingAudit('发卡缺失')
				: passingAudit(),
		)
	throw new Error(`Unexpected chat request: ${prompt.slice(0, 200)}`)
}

const replay = {
	directory,
	mode: 'record',
	fetch,
	case: 'm1b-art',
	tags: ['synthetic', 'not-a-provider-recording'],
} as const
const path = await mkdtemp(join(homedir(), '.m1b-art-author-'))
try {
	await rm(join(directory, 'cassette.jsonl'), { force: true })
	await rm(join(directory, 'cassette-files'), { recursive: true, force: true })
	using success = await Project.create(join(path, 'success'), {
		...projectSeed,
		volumeIds: ['v1'],
	})
	await runArt(success, replay)
	using failures = await Project.create(join(path, 'failures'), {
		...projectSeed,
		volumeIds: ['v1'],
	})
	await runFailures(failures, replay)
	// Recording persists SSE responses lazily once their stream finishes; give
	// the trailing writes a tick to land, then verify kernel coverage.
	await setTimeout(500)
	const rows = (await readFile(join(directory, 'cassette.jsonl'), 'utf8'))
		.split('\n')
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { path: string })
	const chatRows = rows.filter((row) => row.path === '/v1/chat/completions')
	assert.ok(
		chatRows.length >= 20,
		`cassette must record the kernel tool-call traffic, got only ${chatRows.length} chat rows`,
	)
	console.log(`cassette: ${rows.length} rows, ${chatRows.length} chat`)
} finally {
	await rm(path, { recursive: true, force: true })
}
