import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
	kernelFinishTools,
	kernelRequest,
	kernelRequestText,
	kernelSse,
	kernelSseTurn,
} from '../../kernel-sse'
import { picture } from '../m1b-art/fixture'
import {
	directory,
	instruction,
	rewritten,
	rule,
	runRevisions,
} from './fixture'

function sse(content: string) {
	return new Response(
		`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] })}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

// The author is invoked with NL_REPLAY=strict like every cassette build; the
// production worker would otherwise wrap the fetch below in its own strict
// replay layer against the default cassette directory and miss every
// kernel-era request before it reaches the synthetic responder. Blank the
// environment mode so the inner layer stays transparent; the explicit record
// options carry the cassette.
process.env.NL_REPLAY = ''

let rewrites = 0
// Synthetic SSE and images generated in-process; never contacts a provider.
const fetch: typeof globalThis.fetch = async (input, init) => {
	const request = new Request(input, init)
	const url = new URL(request.url)
	assert.equal(url.origin, 'https://relay.invalid')
	if (url.pathname.startsWith('/v1/images/')) {
		const form = url.pathname.endsWith('/edits')
			? await request.formData()
			: undefined
		const body = form ? Object.fromEntries(form) : await request.json()
		const [width, height] = String(body.size).split('x').map(Number)
		return Response.json({
			data: [
				{
					b64_json: (
						await picture(width, height, body.background === 'transparent')
					).toString('base64'),
				},
			],
		})
	}
	assert.equal(url.pathname, '/v1/chat/completions')
	const body = await request.json()
	// Kernel-era painter slots and visual audit answer through native tool
	// calling; scene rewrites use the kernel scene.write / ledger flow.
	const finishTools = kernelFinishTools(body)
	if (finishTools.includes('submit_image_slots'))
		return kernelSse('submit_image_slots', {
			subject: '柔和的暮光照着 Ada。',
			pose: 'standing',
			camera: 'portrait framing',
			lighting: 'dusk light',
			mood: 'quiet',
		})
	if (finishTools.includes('submit_visual_audit'))
		return kernelSse('submit_visual_audit', {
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
	const { tools, toolResults, text } = kernelRequest(body)

	// Kernel-era scene rewrite (spec §4.3): a single scene.write run with the
	// creator instruction — first turn checks the draft, second submits it.
	if (tools.includes('submit_scene')) {
		assert.ok(
			text.includes(`Creator rewrite instruction: ${instruction}`),
			'rewrite instruction missing from the scene.write assignment',
		)
		assert.match(text, /暮色中，一只纸船从桥下漂过。/)
		// The chapter rule is saved between the editor rewrite and the chat
		// entry; each rewrite turn repeats its assignment, so only count the
		// first turn of every run.
		if (toolResults === 0) {
			rewrites++
			assert.equal(text.includes(rule), rewrites > 1)
		}
		if (toolResults === 0)
			return kernelSseTurn('Rewriting the scene.', [
				{ name: 'check_nvs', args: { nvs: rewritten } },
			])
		return kernelSseTurn('The rewrite compiles; submitting.', [
			{ name: 'submit_scene', args: { nvs: rewritten, proposedMarks: [] } },
		])
	}
	if (tools.includes('submit_ledger'))
		return kernelSse('submit_ledger', {
			facts: [],
			injuries: [],
			openThreads: [],
		})
	return sse(JSON.stringify({ content: '柔和的暮光照着 Ada。' }))
}

const path = await mkdtemp(join(homedir(), '.m2-revisions-author-'))
try {
	await rm(join(directory, 'cassette.jsonl'), { force: true })
	await rm(join(directory, 'cassette-files'), { recursive: true, force: true })
	const { project } = await runRevisions(path, {
		directory,
		mode: 'record',
		fetch,
		case: 'm2-revisions',
		tags: ['synthetic', 'not-a-provider-recording'],
	})
	project.close()
	assert.equal(rewrites, 2)
} finally {
	await rm(path, { recursive: true, force: true })
}
