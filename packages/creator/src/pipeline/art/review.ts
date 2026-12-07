import { createHash } from 'node:crypto'
import { arr, bool, num, obj, oneOf, opt, str } from '@earendil-works/pi-schema'
import sharp from 'sharp'
import { type AgentContext, runStructured } from '../../agent/index.js'
import { loadPrompt } from '../../agent/prompts.js'

/**
 * Visual review of one candidate image on the agent kernel (spec §4.6): the
 * reviewer scores every check independently; the paint loop picks the best
 * candidate across the round and derives the retry strategy from the worst
 * failing check. Pass = every score at or above {@link reviewPassThreshold}
 * and no failing check listed.
 */
export const reviewChecks = [
	'identity',
	'anchors',
	'description',
	'style',
	'artifacts',
] as const
export type ReviewCheck = (typeof reviewChecks)[number]
export const reviewPassThreshold = 0.5

/**
 * Style is judged as per-item comparisons against the style reference images
 * (or the written style description when no references reached the painter):
 * line weight, skin rendering, shadow depth and fragment texture. Any failing
 * item fails the `style` check.
 */
export const styleItems = [
	'lineWeight',
	'skin',
	'shadowDepth',
	'fragmentTexture',
] as const
export type StyleItem = (typeof styleItems)[number]

const styleItemVerdictSchema = obj({ pass: bool(), reason: str() })

const auditOutputSchema = obj({
	identity: num({ minimum: 0, maximum: 1 }),
	anchors: num({ minimum: 0, maximum: 1 }),
	description: num({ minimum: 0, maximum: 1 }),
	style: num({ minimum: 0, maximum: 1 }),
	artifacts: num({ minimum: 0, maximum: 1 }),
	styleItems: obj({
		lineWeight: styleItemVerdictSchema,
		skin: styleItemVerdictSchema,
		shadowDepth: styleItemVerdictSchema,
		fragmentTexture: styleItemVerdictSchema,
	}),
	failedChecks: arr(oneOf(reviewChecks), { uniqueItems: true }),
	feedback: str(),
	styleReferenceFeedback: opt(str()),
})

export type StyleItemVerdict = { pass: boolean; reason: string }

export type VisualAudit = {
	scores: Record<ReviewCheck, number>
	styleItems: Record<StyleItem, StyleItemVerdict>
	failedChecks: ReviewCheck[]
	feedback: string
	styleReferenceFeedback?: string
}

export type AuditInput = {
	kind: string
	/**
	 * SHA-256 of the audited candidate bytes and its reference images. The
	 * journal input hash covers only this structured input — not the images in
	 * the context blocks — so without the digest two different candidates or
	 * reference sets of the same asset+round would collide and the later one
	 * would silently reuse the first one's audit.
	 */
	candidateDigest: string
	/** The compiled image prompt the painter saw (audit numbering). */
	imagePrompt: string
	/** Original or adapted brief the image is verified against. */
	brief: string
	/** Saved expression cue for expression edits. */
	expressionCue?: string
	/** Preservation context for expression edits. */
	preservation?: string
	/** Non-graphic adaptation guidance when the work is desensitized. */
	moderationGuidance?: string
	/**
	 * Transparency note describing how transparent pixels in the audit stack
	 * were composited for vision review. Populated automatically by
	 * {@link auditImage} whenever any candidate or reference image has alpha.
	 */
	transparencyHint?: string
}

/**
 * Neutral light gray onto which transparent audit images are flattened before
 * sending to the vision model. Keeps white garments and edge halos visible
 * against the backdrop (unlike pure white) without introducing dark-background
 * misreads or checkerboard pattern noise.
 */
export const auditTransparentBackground = '#e5e5e5'

function formatTransparencyHint(
	imageNumbers: readonly number[],
): string | undefined {
	if (imageNumbers.length === 0) return undefined
	const label =
		imageNumbers.length === 1
			? `Image ${imageNumbers[0]}`
			: `Images ${imageNumbers.join(', ')}`
	return `Transparent areas in ${label} are flattened onto a solid light gray (${auditTransparentBackground}) background for review; that light gray background is not part of the artwork.`
}

async function prepareAuditImages(
	images: readonly { png: Buffer; mimeType?: string }[],
) {
	const results = await Promise.all(
		images.map(async (image) => {
			const { hasAlpha } = await sharp(image.png).metadata()
			if (!hasAlpha) return { image, wasTransparent: false }
			return {
				image: {
					png: await sharp(image.png)
						.flatten({ background: auditTransparentBackground })
						.png()
						.toBuffer(),
					mimeType: 'image/png' as const,
				},
				wasTransparent: true,
			}
		}),
	)
	const flattened = results.flatMap((entry, index) =>
		entry.wasTransparent ? [index + 1] : [],
	)
	return {
		images: results.map((entry) => entry.image),
		transparencyHint: formatTransparencyHint(flattened),
	}
}
export const reviewVisualPrompt = loadPrompt('art.review-visual')

function verdict(output: {
	identity: number
	anchors: number
	description: number
	style: number
	artifacts: number
	styleItems: Record<StyleItem, StyleItemVerdict>
	failedChecks: string[]
	feedback: string
	styleReferenceFeedback?: string
}): VisualAudit {
	const failedItems = styleItems.filter((item) => !output.styleItems[item].pass)
	const scores: Record<ReviewCheck, number> = {
		identity: output.identity,
		anchors: output.anchors,
		description: output.description,
		// A failing style item fails the style check even when the model
		// scored style at or above the threshold; the score stays the ground
		// truth for ranking, so it is clamped just below the threshold rather
		// than rewritten to a fixed value.
		style: failedItems.length
			? Math.min(output.style, reviewPassThreshold - 0.01)
			: output.style,
		artifacts: output.artifacts,
	}
	// The score is the ground truth; a model that lists a passing check in
	// failedChecks (or omits a failing one) is corrected deterministically so
	// the retry strategy keys off one consistent signal.
	const failedChecks = reviewChecks.filter(
		(check) => scores[check] < reviewPassThreshold,
	)
	return {
		scores,
		styleItems: output.styleItems,
		failedChecks,
		feedback: output.feedback,
		...(output.styleReferenceFeedback
			? { styleReferenceFeedback: output.styleReferenceFeedback }
			: {}),
	}
}

export function auditPassed(audit: VisualAudit) {
	return audit.failedChecks.length === 0
}

/** Ordering key: fewer failing checks first, then higher summed score. */
export function auditRank(audit: VisualAudit) {
	return {
		failures: audit.failedChecks.length,
		total: reviewChecks.reduce((sum, check) => sum + audit.scores[check], 0),
	}
}

/** Total ordering over audits: fewer failed checks first, then higher score sum. */
export function compareAudits(a: VisualAudit, b: VisualAudit) {
	const left = auditRank(a)
	const right = auditRank(b)
	if (left.failures !== right.failures) return left.failures - right.failures
	return right.total - left.total
}

/**
 * The worst failing check steers the retry strategy (spec §4.6): identity and
 * anchors share the identity-reference strategy; the lowest-scoring failing
 * check wins, ties break in schema order.
 */
export function worstFailure(audit: VisualAudit): ReviewCheck | undefined {
	let worst: ReviewCheck | undefined
	for (const check of reviewChecks) {
		if (!audit.failedChecks.includes(check)) continue
		if (!worst || audit.scores[check] < audit.scores[worst]) worst = check
	}
	return worst
}

/** Thrown when the audit itself is content-policy blocked (spec §4.9). */
export class VisualAuditPolicyBlocked extends Error {
	constructor() {
		super('Visual audit blocked by content policy')
	}
}

/** Thrown when the audit itself escalates without returning a verdict. */
export class VisualAuditEscalated extends Error {
	constructor(reason?: string) {
		super(
			reason ? `Visual audit escalated: ${reason}` : 'Visual audit escalated',
		)
	}
}

/**
 * Audit one candidate. `images` is the audit stack in order: the candidate
 * preview first (Image 1), then the references the painter saw. Returns the
 * structured audit, or throws the kernel failure for the caller's retry
 * classification (moderation/transient are image-level concerns upstream).
 */
export async function auditImage(
	ctx: AgentContext,
	images: readonly { png: Buffer; mimeType?: string }[],
	input: Omit<AuditInput, 'candidateDigest'>,
	scopeKey: string,
	workId?: string,
	assetId?: string,
): Promise<VisualAudit> {
	const candidate = images[0]
	if (!candidate) throw new Error('visual audit requires the candidate image')
	const prepared = await prepareAuditImages(images)
	const transparencyHint = input.transparencyHint ?? prepared.transparencyHint
	const digest = createHash('sha256')
	for (const image of images) {
		digest.update(String(image.png.length))
		digest.update(':')
		digest.update(image.png)
	}
	const inputWithDigest: AuditInput = {
		...input,
		...(transparencyHint ? { transparencyHint } : {}),
		candidateDigest: digest.digest('hex'),
	}
	const result = await runStructured(
		{
			prompt: reviewVisualPrompt.ref,
			role: 'visual',
			finishTool: {
				name: 'submit_visual_audit',
				description:
					'Submit the visual audit of the candidate image: five independent scores, the per-item style comparison verdicts, the failing checks and painter feedback.',
			},
			system: (input: AuditInput) => [
				{
					title: 'role',
					body: reviewVisualPrompt.render({ kind: input.kind }),
				},
				...(input.moderationGuidance
					? [{ title: 'red-lines', body: input.moderationGuidance }]
					: []),
			],
			context: (input: AuditInput) => [
				{
					type: 'text' as const,
					text: [
						input.transparencyHint,
						input.moderationGuidance
							? `Adapted image brief: ${input.brief}`
							: `Original image brief (verify independently of the painter's rewrite): ${input.brief}`,
						input.expressionCue
							? `Saved expression cue (verify independently of the painter's rewrite): ${input.expressionCue}`
							: undefined,
						input.preservation
							? `Character preservation context: ${input.preservation}.`
							: undefined,
						`Image prompt the painter saw (reference numbering shifted so Image 1 is the candidate): ${input.imagePrompt}`,
					]
						.filter(Boolean)
						.join('\n'),
				},
				...prepared.images.map((image) => ({
					type: 'image' as const,
					mimeType: image.mimeType ?? ('image/png' as const),
					data: image.png.toString('base64'),
				})),
			],
			task: () =>
				'Audit the first image against the references and the brief; submit the scores through the submit_visual_audit tool.',
			tools: [],
			output: auditOutputSchema,
			verifierVersion: '1',
			budget: { turns: 2, softAt: 1 },
			onExhausted: 'escalate',
			scope: {
				...(workId !== undefined ? { workId } : {}),
				...(assetId !== undefined ? { assetId } : {}),
				stage: 'draw',
				key: scopeKey,
			},
		},
		inputWithDigest,
		ctx,
	)
	if (result.status === 'escalated')
		throw new VisualAuditEscalated(result.reason)
	if (result.status === 'policy_blocked') throw new VisualAuditPolicyBlocked()
	return verdict(result.value)
}
