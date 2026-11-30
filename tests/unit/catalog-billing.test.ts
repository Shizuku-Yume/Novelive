/**
 * Catalog billing declarations (arch-hardening rework round 2, Task 02/2+3):
 * production reservation accounting must match the pre-refactor baseline for
 * the catalog models, resolved from explicit catalog entries — never from
 * model-id branches inside `usage/spend`.
 */
import sharp from 'sharp'
import { expect, test } from 'vitest'
import { catalogBilling } from '../../packages/creator/src/models/catalog/billing'
import { quoteSpend } from '../../packages/creator/src/usage/spend'
import { createTaskBudget } from '../../packages/creator/src/usage/task-budget'

function textRequest(model: string, maxTokens = 128) {
	return new Request('https://relay.invalid/v1/chat/completions', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			model,
			max_tokens: maxTokens,
			messages: [{ role: 'user', content: 'hi' }],
		}),
	})
}

function imageRequest(model: string, n = 1) {
	return new Request('https://relay.invalid/v1/images/generations', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ model, n }),
	})
}

function sseOk(total: number) {
	return new Response(
		`data: ${JSON.stringify({
			choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }],
			usage: {
				prompt_tokens: 1,
				completion_tokens: total - 1,
				total_tokens: total,
			},
		})}\n\ndata: [DONE]\n\n`,
		{ headers: { 'content-type': 'text/event-stream' } },
	)
}

test('the catalog declares exactly the three specially-billed models of the baseline', () => {
	// Baseline 7cd5d429 hardcoded: 5× output overshoot for devin-swe-2-1;
	// images×3 plus a count*31_000 token floor for gpt-image-2.6-sunburst;
	// a flat 1120 tokens per image input for the gemini vision slot.
	expect(catalogBilling).toEqual({
		'devin-swe-2-1': { outputOvershootFactor: 5 },
		'gpt-image-2.6-sunburst': {
			imageOutputsPerRequest: 3,
			imageMinTokensPerRequest: 31_000,
		},
		'gemini-3.8-flash': { visionTokensPerImage: 1120 },
	})
})

test('a production task budget resolves the catalog declaration: 5× reserved output tokens vs an undeclared model', async () => {
	// The production construction (chat/turn.ts) wraps the transport with the
	// catalog table. Compare the RESERVED tokens of one identical request
	// body through that wrapper against a wrapper without the table: the
	// input-side estimate is identical for the same body, so the difference
	// is exactly the output-overshoot factor applied to max_tokens.
	const init = {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			model: 'devin-swe-2-1',
			messages: [{ role: 'user', content: 'hi' }],
			max_tokens: 100,
		}),
	}
	const transport = async () => sseOk(100)

	const declaredBudget = createTaskBudget()
	const declaredFetch = declaredBudget.wrapFetch(transport, {
		billing: { modelBilling: catalogBilling },
	})
	const undeclaredBudget = createTaskBudget()
	const undeclaredFetch = undeclaredBudget.wrapFetch(transport)

	// Reservations are read before the response body is consumed, while they
	// still hold their reserved (not yet settled) token counts.
	const declaredResponse = await declaredFetch(
		'https://relay.invalid/v1/chat/completions',
		init,
	)
	const declaredReserved = declaredBudget.snapshot().tokens
	await declaredResponse.text()
	const undeclaredResponse = await undeclaredFetch(
		'https://relay.invalid/v1/chat/completions',
		init,
	)
	const undeclaredReserved = undeclaredBudget.snapshot().tokens
	await undeclaredResponse.text()

	// Same request body → identical input estimate; the reserved output
	// tokens of the catalog-declared model are exactly 5× the undeclared
	// model's 1× reservation of the same 100 requested output tokens.
	expect(declaredReserved - undeclaredReserved).toBe((5 - 1) * 100)

	// Both settle to the same actual usage afterwards.
	expect(declaredBudget.snapshot().tokens).toBe(100)
	expect(undeclaredBudget.snapshot().tokens).toBe(100)

	// And through one shared production wrapper the declared model reserves
	// exactly 5× the output tokens of an undeclared model for the same
	// request shape: the input-side tokenizer delta of the two bodies is
	// measured independently with billing disabled, so the remaining
	// difference is exactly the factor applied to the 100 requested output
	// tokens.
	const sharedBudget = createTaskBudget()
	const sharedFetch = sharedBudget.wrapFetch(transport, {
		billing: { modelBilling: catalogBilling },
	})
	const undeclaredInit = {
		...init,
		body: JSON.stringify({
			model: 'undeclared-fixture-model',
			messages: [{ role: 'user', content: 'hi' }],
			max_tokens: 100,
		}),
	}
	const declaredThroughShared = await sharedFetch(
		'https://relay.invalid/v1/chat/completions',
		init,
	)
	const declaredSharedReserved = sharedBudget.snapshot().tokens
	await declaredThroughShared.text()
	const undeclaredThroughShared = await sharedFetch(
		'https://relay.invalid/v1/chat/completions',
		undeclaredInit,
	)
	const undeclaredSharedReserved = sharedBudget.snapshot().tokens - 100 // the first request has settled to 100 by now
	await undeclaredThroughShared.text()

	// Input-side tokenizer delta of the two bodies, measured with generic 1×
	// billing where both carry exactly one unit of output reservation.
	const genericDeclared = await quoteSpend(textRequest('devin-swe-2-1', 100))
	const genericUndeclared = await quoteSpend(
		textRequest('undeclared-fixture-model', 100),
	)
	const inputDelta = genericDeclared.tokens - genericUndeclared.tokens
	expect(declaredSharedReserved - undeclaredSharedReserved - inputDelta).toBe(
		(5 - 1) * 100,
	)
})

test('an undeclared look-alike string is not treated specially', async () => {
	const options = { modelBilling: catalogBilling }
	for (const lookalike of [
		'devin-swe-2-1-preview',
		'Devin-SWE-2-1',
		'devin-swe-2',
		'openai/devin-swe-2-1',
		'gemini-3.8-flash-experimental',
		'gpt-image-2.6-sunburst-2',
	]) {
		const declared = await quoteSpend(textRequest(lookalike, 128), options)
		const generic = await quoteSpend(textRequest(lookalike, 128))
		// Undeclared: exactly the generic 1× reservation — no prefix, no
		// case-insensitive, no vendor-stripped matching.
		expect(declared).toEqual(generic)
	}
	// And the exact catalog id IS special, pinning the exactness of the lookup.
	const special = await quoteSpend(textRequest('devin-swe-2-1', 128), options)
	const plain = await quoteSpend(textRequest('devin-swe-2-1', 128))
	expect(special.tokens - plain.tokens).toBe(4 * 128)
})

test('gpt-image-2.6-sunburst catalog declaration reproduces the baseline image accounting', async () => {
	const options = { modelBilling: catalogBilling }
	// Baseline: images×3 reserved outputs per requested count, and a floor of
	// count*31_000 tokens winning over the per-image reservation.
	expect(
		await quoteSpend(imageRequest('gpt-image-2.6-sunburst', 1), options),
	).toEqual({
		tokens: 31_000,
		images: 3,
	})
	expect(
		await quoteSpend(imageRequest('gpt-image-2.6-sunburst', 2), options),
	).toEqual({
		tokens: 62_000,
		images: 6,
	})
	// Undeclared image model: one output per request, no floor.
	expect(
		await quoteSpend(imageRequest('any-other-image-model', 1), options),
	).toEqual({
		tokens: 7000,
		images: 1,
	})
})

test('gemini-3.8-flash catalog declaration reproduces the baseline flat vision rate', async () => {
	const pixels = await sharp({
		create: { width: 1025, height: 12, channels: 3, background: '#fff' },
	})
		.png()
		.toBuffer()
	const vision = (model: string) =>
		new Request('https://relay.invalid/v1/chat/completions', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({
				model,
				max_tokens: 32,
				messages: [
					{
						role: 'user',
						content: [
							{
								type: 'image_url',
								image_url: `data:image/png;base64,${pixels.toString('base64')}`,
							},
						],
					},
				],
			}),
		})
	// Baseline: the gemini vision slot bills a flat 1120 tokens per image
	// regardless of dimensions, instead of the endpoint wire format's
	// size-based computation. The same body without the declaration bills
	// this 1025×12 image by tiles: 85 + 170 × 3 × 1 = 595. Same request body
	// both times, so the difference isolates the per-image component exactly.
	const declared = await quoteSpend(vision('gemini-3.8-flash'), {
		modelBilling: catalogBilling,
	})
	const undeclared = await quoteSpend(vision('gemini-3.8-flash'))
	expect(declared.tokens - undeclared.tokens).toBe(1120 - 595)
})

test('billingFor throws on an unknown billing key instead of silently falling back', async () => {
	const misspelled = {
		modelBilling: {
			'fixture-model': { outputOvershootfactor: 5 } as never,
		},
	}
	await expect(
		quoteSpend(textRequest('fixture-model', 128), misspelled),
	).rejects.toThrow('未知的 modelBilling 字段 outputOvershootfactor')
	// Every declared key still validates its value range.
	await expect(
		quoteSpend(textRequest('fixture-model', 128), {
			modelBilling: { 'fixture-model': { outputOvershootFactor: 0 } },
		}),
	).rejects.toThrow('modelBilling.outputOvershootFactor')
	await expect(
		quoteSpend(imageRequest('fixture-image', 1), {
			modelBilling: { 'fixture-image': { imageOutputsPerRequest: 0 } },
		}),
	).rejects.toThrow('modelBilling.imageOutputsPerRequest')
	// A correct declaration is accepted unchanged.
	await expect(
		quoteSpend(textRequest('fixture-model', 128), {
			modelBilling: { 'fixture-model': { outputOvershootFactor: 5 } },
		}),
	).resolves.toBeDefined()
})
