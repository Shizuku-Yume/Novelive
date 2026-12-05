import sharp from 'sharp'
import { runStructured } from '../../agent/index.js'
import { recordTraceImage } from '../../agent/workflows.js'
import {
	imageReferenceLimit,
	resolveImageCapabilities,
} from '../../models/image'
import { MattingUnavailableError, removeBackground } from './background'
import { checkImage, type Dimensions } from './check'
import { generationReferenceFilter, hasTextOnlyCharacterStyle } from './drawing'
import { imageRenderer } from './models'
import {
	type ArtContext,
	agentContext,
	type CostumeCandidateBudget,
	nonGraphicPrompt,
	type PaintStop,
	styleAdvisoryPrompt,
} from './production'
import {
	compileImagePrompt,
	compileSlots,
	type Drawing,
	expressionPreservation,
	type PainterSlots,
	painterSlotInput,
	painterSlotSpec,
	type RetryAdjustment,
} from './prompt'
import {
	auditImage,
	auditPassed,
	compareAudits,
	type VisualAudit,
	VisualAuditEscalated,
	VisualAuditPolicyBlocked,
	worstFailure,
} from './review'

async function boundAuditImage(png: Buffer) {
	const image = sharp(png)
	const metadata = await image.metadata()
	let { width, height } = metadata
	const edge = 1536
	if (width > edge || height > edge) {
		const { data, info } = await image
			.resize({ width: edge, height: edge, fit: 'inside' })
			.png()
			.toBuffer({ resolveWithObject: true })
		png = data
		width = info.width
		height = info.height
	}
	return { png, width, height, hasAlpha: metadata.hasAlpha }
}

async function auditPreview(image: Buffer) {
	const { png, width, height, hasAlpha } = await boundAuditImage(image)
	if (!hasAlpha) return { png }
	const tile = Math.max(1, Math.round(Math.min(width, height) / 24))
	const checkerboard = Buffer.from(
		`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><defs><pattern id="checker" width="${tile * 2}" height="${tile * 2}" patternUnits="userSpaceOnUse"><rect width="${tile * 2}" height="${tile * 2}" fill="#ddd"/><path d="M0 0h${tile}v${tile}H0z M${tile} ${tile}h${tile}v${tile}h-${tile}z" fill="#aaa"/></pattern></defs><rect width="100%" height="100%" fill="url(#checker)"/></svg>`,
	)
	return {
		png: await sharp(checkerboard)
			.composite([{ input: png }])
			.removeAlpha()
			.png()
			.toBuffer(),
		transparencyHint:
			'The gray checkerboard in Image 1 shows transparency; it is not part of the artwork.',
	}
}

export async function paint(
	ctx: ArtContext,
	drawing: Drawing,
	target: Dimensions,
	transparent: boolean,
	derived = false,
	optionalReference = false,
	candidateBudget?: CostumeCandidateBudget,
	framingRecovery?: string,
	candidateCount = 1,
	scopeId?: string,
) {
	ctx.render ??= imageRenderer(
		ctx.options.image,
		ctx.options,
		ctx.options.imageGenerationReplay,
	)
	const render = ctx.render
	const referenceLimit = imageReferenceLimit(
		resolveImageCapabilities(ctx.options.image.family),
	)
	const references = drawing.references.slice(0, referenceLimit)
	const auditRefs = await Promise.all(
		references.map(async (ref, i) => {
			const image = sharp(await ctx.project.readFile(ref.path))
			return (
				derived && i === 0 ? image.resize({ ...target, fit: 'fill' }) : image
			)
				.png()
				.toBuffer()
		}),
	)
	const auditDrawing = { ...drawing, references }
	const expression = drawing.kind === 'expression'
	const forGeneration = generationReferenceFilter(auditDrawing)
	const textOnlyStyle = hasTextOnlyCharacterStyle(auditDrawing)
	// Reference bytes by path: retry strategies reorder or drop entries in
	// the working copy, and each round's generation refs must follow the
	// working order so the image model receives exactly what the compiled
	// prompt declares.
	const refBytes = new Map<string, Buffer>()
	references.forEach((reference, index) => {
		if (!refBytes.has(reference.path))
			refBytes.set(reference.path, auditRefs[index])
	})
	const promptDrawing = {
		...drawing,
		references: references.filter(forGeneration),
	}
	const generationRefs = (drawingRefs: Drawing['references']) =>
		drawingRefs.flatMap((reference) => {
			const bytes = refBytes.get(reference.path)
			return bytes ? [bytes] : []
		})
	const brief = [
		drawing.description,
		expression ? undefined : drawing.characterDescriptionFallback,
	]
		.filter(Boolean)
		.join('；')
	// Journaling needs the work scope; candidates() (confirm point 1) runs
	// before production starts and has none — those runs stay unjournaled.
	const readScope = ctx.options.readScope ?? ctx.scope
	const workId = readScope.level === 'work' ? readScope.workId : undefined
	const unit = scopeId ?? drawing.kind
	const painterConnection = derived
		? ctx.options.fast
		: transparent
			? (ctx.options.portrait ?? ctx.options.main)
			: ctx.options.main
	const signal = ctx.options.signal
	const painterCtx = agentContext(ctx, painterConnection)
	if (!ctx.options.visual)
		throw new Error('drawing requested for a run without the art stage')
	const visualCtx = agentContext(ctx, ctx.options.visual)
	let issue = '没有生成可用图片。'
	let feedback = framingRecovery
		? 'Keep the entire head and both sides of the character inside the canvas, with clear transparent margins at the top and sides.'
		: ''
	let reviewed: Buffer | undefined
	let neededUnavailableMatting = false
	// Every technically valid candidate across all rounds, best-audit first;
	// persisted when a base asset exhausts its retries into `needs_attention`.
	const auditedCandidates: { png: Buffer; audit: VisualAudit }[] = []
	const stopped = (stop: PaintStop, message = issue) => ({
		issue: message,
		reviewed,
		stop,
		auditedCandidates,
		mainWouldOffer:
			!neededUnavailableMatting &&
			(stop === 'retries' || stop === 'moderation'),
	})
	let moderated = false
	// The non-graphic constraint reaches the painter two ways: up front
	// for a desensitized work, or on the retry after a policy block (spec
	// §4.9) regardless of the work's desensitization.
	const nonGraphic = nonGraphicPrompt.render({}).trim()
	const moderationGuidance = ctx.options.desensitized ? nonGraphic : undefined
	let attempt = 0
	let slots: PainterSlots | undefined
	let adjustment: RetryAdjustment | undefined = feedback
		? { kind: 'technical', note: feedback }
		: undefined
	// Reference-mutation retry strategies apply to a per-round working copy;
	// the original drawing stays untouched for the audit prompt.
	let working = promptDrawing
	let identityStrengthened = false
	let boundedRefs: Promise<Buffer[]> | undefined
	const auditOne = async (
		png: Buffer,
		round: number,
		index: number,
		roundSlots: PainterSlots,
	): Promise<VisualAudit> => {
		boundedRefs ??= Promise.all(
			auditRefs.map(
				async (reference) => (await boundAuditImage(reference)).png,
			),
		)
		const preview = await auditPreview(png)
		// Persist the technically-valid round candidate for the run history
		// before the audit runs: the journal row keys on the audit scope key
		// (`audit:<unit>:<round>:<index>`), the bytes live in the creator
		// cache content-addressed. Persistence is observability — it logs and
		// continues, never fails the paint.
		if (workId !== undefined)
			void recordTraceImage(ctx.project.database, ctx.options.cacheDir, {
				workId,
				scopeKey: `audit:${unit}:${round}:${index}`,
				...(scopeId !== undefined ? { assetId: scopeId } : {}),
				round,
				index,
				png,
			}).catch(() => {})
		// The audit always compares against the stable original reference set
		// (never the per-round retry mutations): the auditor judges identity
		// and style against the same anchors every round.
		const auditDrawingPrompt = compileImagePrompt(
			textOnlyStyle ? promptDrawing : { ...promptDrawing, references },
			roundSlots,
			undefined,
			2,
		)
		return auditImage(
			visualCtx,
			[{ png: preview.png }, ...(await boundedRefs).map((png) => ({ png }))],
			{
				kind: drawing.kind,
				imagePrompt: auditDrawingPrompt,
				brief:
					moderationGuidance || moderated
						? compileSlots(
								roundSlots,
								drawing.kind !== 'character' && !expression,
							)
						: brief,
				...(roundSlots.expressionCue
					? { expressionCue: roundSlots.expressionCue }
					: {}),
				...(expression
					? { preservation: expressionPreservation(drawing) }
					: {}),
				...(textOnlyStyle ? { textOnlyStyle: drawing.style } : {}),
				...(textOnlyStyle && promptDrawing.references.length < auditRefs.length
					? {
							styleAdvisory: styleAdvisoryPrompt
								.render({
									references: references
										.flatMap(({ role }, index) =>
											role === 'style'
												? [`Image ${index + 2} is a style reference only.`]
												: [],
										)
										.join(' '),
								})
								.trim(),
						}
					: {}),
				...(moderationGuidance || moderated
					? { moderationGuidance: moderationGuidance ?? nonGraphic }
					: {}),
				...(preview.transparencyHint
					? { transparencyHint: preview.transparencyHint }
					: {}),
			},
			`audit:${unit}:${round}:${index}`,
			workId,
			scopeId,
		)
	}
	while (attempt <= ctx.options.image.retries) {
		if (!slots) {
			const result = await runStructured(
				{
					...painterSlotSpec(),
					role: derived ? 'fast' : 'main',
					scope: {
						stage: 'draw',
						workId,
						...(scopeId !== undefined ? { assetId: scopeId } : {}),
						key: `painter:${unit}:${attempt}`,
					},
				},
				painterSlotInput(drawing, brief, {
					...(feedback ? { feedback } : {}),
					...(moderationGuidance || moderated
						? { moderationGuidance: moderationGuidance ?? nonGraphic }
						: {}),
				}),
				painterCtx,
			)
			if (result.status === 'escalated')
				return stopped(
					'escalated',
					auditedCandidates.length
						? issue
						: result.reason
							? `Painter slots escalated: ${result.reason}`
							: 'Painter slots escalated',
				)
			if (result.status === 'policy_blocked') {
				// A moderated slot fill is the asset-level policy block (spec
				// §4.9): the painter rewrites under the non-graphic constraint
				// once; a second block ends the asset in the moderation stop.
				if (moderated) return stopped('moderation', '画面内容被审核拒绝。')
				moderated = true
				adjustment = { kind: 'moderation' }
				continue
			}
			slots = result.value
			// The feedback went into the refill input; keeping it around any
			// longer would leak it into unrelated technical-retry notes.
			feedback = ''
		}
		const roundSlots = slots
		const prompt = compileImagePrompt(working, roundSlots, adjustment, 1)
		adjustment = undefined
		// Base assets draw `candidateCount` concurrent samples of the same
		// compiled prompt; diversity comes from the image model's sampling.
		const roundRefs = generationRefs(working.references)
		const renders = Array.from({ length: candidateCount }, () =>
			render(prompt, roundRefs, target, transparent),
		)
		// A throwing renderer rejects Promise.all before its sibling candidates
		// finish; flushing them first keeps the loser from surfacing as an
		// unhandled rejection. The error itself always propagates unchanged.
		const generations = await Promise.all(renders).catch(
			async (error: unknown) => {
				await Promise.allSettled(renders)
				throw error
			},
		)
		type RoundCandidate = { png: Buffer; audit: VisualAudit }
		const round: RoundCandidate[] = []
		let roundIssue = ''
		let roundStop: { stop: PaintStop; message?: string } | undefined
		let generationFailed = 0
		let generationModerated = false
		let auditModerated = false
		let auditEscalated: string | undefined
		const auditErrors: unknown[] = []
		// Both candidates of a round audit concurrently: the audits are
		// independent visual reviews and the round only continues once every
		// technically valid candidate has its scores.
		const audits: Promise<void>[] = []
		for (const [index, result] of generations.entries()) {
			if ('error' in result) {
				signal?.throwIfAborted()
				generationFailed++
				roundIssue = result.error.message
				if (result.doNotRegenerate) roundStop = { stop: 'provider-outcome' }
				else if (result.error.code === 'unsupported')
					roundStop = { stop: 'provider-unsupported' }
				else if (result.error.code === 'moderation') {
					if (optionalReference && (result.referenceModerated || moderated))
						roundStop = { stop: 'reference' }
					else if (moderated) roundStop = { stop: 'moderation' }
					else generationModerated = true
				}
				continue
			}
			const checks = {
				transparent,
				base: derived ? roundRefs[0] : undefined,
				variant: drawing.kind === 'variant',
			}
			let checked = await checkImage(result.bytes, target, checks)
			if ('issue' in checked && checked.unsupported) {
				let recovered: Buffer | undefined
				try {
					recovered = await removeBackground(result.bytes, signal)
				} catch (error) {
					signal?.throwIfAborted()
					if (!(error instanceof MattingUnavailableError)) throw error
					if (!candidateBudget) throw error
					neededUnavailableMatting = true
					candidateBudget.matting.error = error
				}
				if (recovered) checked = await checkImage(recovered, target, checks)
				else if (!('issue' in checked && !checked.unsupported)) {
					// Matting unavailable or unrecoverable transparency failure:
					// the candidate is not auditable; count it as a technical stop
					// only when no other candidate this round fares better.
					roundIssue = checked.issue
					continue
				}
			}
			if ('issue' in checked) {
				if (checked.unsupported) {
					roundStop = { stop: 'unsupported', message: checked.issue }
					continue
				}
				roundIssue = checked.issue
				feedback = checked.issue
				continue
			}
			reviewed = checked.png
			audits.push(
				auditOne(checked.png, attempt, index, roundSlots).then(
					(audit) => {
						round.push({ png: checked.png, audit })
					},
					(error: unknown) => {
						// A policy-blocked audit is the audit-level moderation event
						// (spec §4.9): the candidate cannot be scored this round; the
						// retry carries the non-graphic constraint to both painter and
						// auditor, and a repeated block ends the asset as moderated.
						if (error instanceof VisualAuditPolicyBlocked) auditModerated = true
						else if (error instanceof VisualAuditEscalated)
							auditEscalated ??= error.message
						else auditErrors.push(error)
					},
				),
			)
		}
		await Promise.all(audits)
		if (auditErrors.length) throw auditErrors[0]
		auditedCandidates.push(...round)
		auditedCandidates.sort((a, b) => compareAudits(a.audit, b.audit))
		if (roundStop && round.length === 0)
			return stopped(roundStop.stop, roundStop.message ?? roundIssue)
		if (generationModerated && round.length === 0) {
			moderated = true
			slots = undefined
			adjustment = { kind: 'moderation' }
			continue
		}
		if (auditModerated) {
			if (moderated) return stopped('moderation', '画面内容被审核拒绝。')
			moderated = true
			slots = undefined
			adjustment = { kind: 'moderation' }
			continue
		}
		if (auditEscalated && round.length === 0)
			return stopped(
				'escalated',
				auditedCandidates.length ? issue : auditEscalated,
			)
		attempt++
		const passing = round.filter(({ audit }) => auditPassed(audit))
		if (passing.length) {
			passing.sort((a, b) => compareAudits(a.audit, b.audit))
			return { png: passing[0].png }
		}
		if (round.length === 0) {
			issue = roundIssue || issue
			if (generationFailed && !roundIssue) issue = '没有生成可用图片。'
			if (attempt > ctx.options.image.retries) break
			// Technical-check failures carry their issue verbatim into the next
			// prompt compile; pure provider/generation failures retry unchanged.
			adjustment = feedback ? { kind: 'technical', note: feedback } : undefined
			feedback = ''
			continue
		}
		// Review rejections: the worst failing check across the round's best
		// candidate picks the retry strategy (spec §4.6).
		const best = round.sort((a, b) => compareAudits(a.audit, b.audit))[0]
		const worst = worstFailure(best.audit)
		issue = feedback =
			best.audit.feedback ||
			`视觉审核未通过：${best.audit.failedChecks.join('、')}`
		if (attempt > ctx.options.image.retries) break
		switch (worst) {
			case 'artifacts':
				adjustment = { kind: 'reseed' }
				break
			case 'description':
				slots = undefined
				adjustment = { kind: 'reslot', note: feedback }
				break
			case 'style': {
				const styleCount = working.references.filter(
					({ role }) => role === 'style',
				).length
				if (styleCount > 1) {
					// Drop the trailing supplemental style reference: the leading
					// main visual is the confirmed style target, the supplements are
					// the adjustable noise.
					const lastStyle = working.references
						.map(({ role }) => role)
						.lastIndexOf('style')
					working = {
						...working,
						references: working.references.filter(
							(_, index) => index !== lastStyle,
						),
					}
				}
				// Text-only-style characters get the auditor's advisory wording
				// in place of the reference comparison the painter cannot see.
				adjustment = {
					kind: 'style',
					note: best.audit.styleReferenceFeedback ?? feedback,
				}
				break
			}
			case 'identity':
			case 'anchors': {
				if (!identityStrengthened) {
					identityStrengthened = true
					const identity = working.references.filter(
						({ role }) => role === 'identity' || role === 'base',
					)
					const rest = working.references.filter(
						({ role }) => role !== 'identity' && role !== 'base',
					)
					working = {
						...working,
						references: [...identity, ...rest].slice(0, referenceLimit),
					}
				}
				adjustment = { kind: 'identity', note: feedback }
				break
			}
			default:
				adjustment = { kind: 'reseed' }
		}
		// Reslot retries refill the slots with the audit feedback as input,
		// so keep it alive until the refill consumes it; every other
		// strategy already baked the note into the adjustment.
		if (slots) feedback = ''
	}
	// Matting-unavailable dominates the stop reason only when nothing valid
	// was ever produced: with audited candidates the review feedback is the
	// actionable failure, not the missing matting.
	if (
		neededUnavailableMatting &&
		candidateBudget?.matting.error &&
		auditedCandidates.length === 0
	)
		return stopped('matting', candidateBudget.matting.error.message)
	return stopped('retries')
}
