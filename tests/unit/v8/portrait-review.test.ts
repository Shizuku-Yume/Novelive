import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { expect, test } from 'vitest'
import { createArtInspectTool } from '../../../packages/creator/src/crew/tools/art/inspect'
import { defaultInspectAsset } from '../../../packages/creator/src/crew/workflow/steps/inspect'
import { preparePortraitReview } from '../../../packages/creator/src/crew/workflow/steps/portrait-review'
import type {
	StepExecutionContext,
	StepRunRoleTurnInput,
} from '../../../packages/creator/src/crew/workflow/steps/types'
import {
	type AssetCandidate,
	adoptFormalAssetCandidate,
	createAttempt,
	duringAttempt,
	listAssetCandidates,
	registerPainterCandidate,
} from '../../../packages/creator/src/domain/assets'
import {
	biblePage,
	getCostumeFacing,
	resolveInheritedBible,
	setCostumeFacing,
} from '../../../packages/creator/src/domain/bible'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import { bo } from '../../fixtures/v8-w2/outfits'

async function portrait(opacity: number) {
	return sharp(Buffer.from([15, 45, 90, 0, 10, 70, 30, opacity]), {
		raw: { width: 2, height: 1, channels: 4 },
	})
		.webp({ lossless: true })
		.toBuffer()
}

test('review previews show the candidate and base on the same matte', async () => {
	const candidate = await portrait(255)
	const base = await portrait(128)
	const { images } = await preparePortraitReview(candidate, base)
	const previews = await Promise.all(
		images.map(({ data }) =>
			sharp(Buffer.from(data, 'base64')).raw().toBuffer(),
		),
	)
	expect(previews[0]).toEqual(Buffer.from([229, 229, 229, 10, 70, 30]))
	expect(previews[1].subarray(0, 3)).toEqual(Buffer.from([229, 229, 229]))
	expect(previews[1][3]).toBeGreaterThan(10)
})

const workId = 'a88f688b-58b9-4dfb-9765-84e364254832'
const volumeId = 'vol01'
const assetId = 'bo/default/neutral'
const scope = { workId, volumeId }

async function fixture() {
	const root = await mkdtemp(join(tmpdir(), 'portrait-review-'))
	const project = await DomainProject.create(join(root, 'project'), {
		formatVersion,
		seriesId: 'series',
		title: '立绘',
		volumeIds: [volumeId],
	})
	project.store.upsertWork({ ...scope, title: '画卷', status: 'running' })
	await project.write(projectFiles.character({ level: 'series' }, bo.id), {
		formatVersion,
		entries: [bo],
	})
	const session = (role: 'painter' | 'art_supervisor') =>
		project.store.createSession({
			workId,
			role,
			anchorKind: 'character',
			anchorId: bo.id,
			title: bo.name,
			origin: 'pipeline',
		})
	const painterSession = session('painter')
	const supervisorSession = session('art_supervisor')
	const task = {
		assetId,
		kind: 'character' as const,
		metadata: { characterId: bo.id },
	}
	const character = () =>
		biblePage(project, { ...scope, domain: 'character', objectId: bo.id })
			.resolved.character[0]
	const draw = async (opacity = 255, additionalImages?: Uint8Array[]) =>
		(
			await registerPainterCandidate(project, {
				...scope,
				...task,
				imageData: await portrait(opacity),
				sessionId: painterSession.sessionId,
				additionalImages,
			})
		).candidate
	let turns = 0
	async function inspect(candidate: AssetCandidate, gated = false) {
		const { assetId, candidateId: versionId, filePath, baseAssetId } = candidate
		const asset = project.store.getAsset(workId, assetId)
		if (!asset) throw new Error('Missing candidate asset')
		const ctx = {
			project,
			async runRoleTurn(input: StepRunRoleTurnInput) {
				turns++
				const tool = createArtInspectTool({
					project,
					...scope,
					role: 'art_supervisor',
					sessionId: supervisorSession.sessionId,
					portraitReview: input.portraitReview,
				})
				const pass = { pass: true, reason: '符合' }
				const result = await tool.execute('portrait', {
					assetId,
					versionId,
					verdict: 'pass',
					feedback: '符合',
					failedChecks: [],
					scores: {
						identity: 1,
						anchors: 1,
						description: 1,
						style: 1,
						artifacts: 1,
					},
					styleItems: {
						lineWeight: pass,
						skin: pass,
						shadowDepth: pass,
						fragmentTexture: pass,
					},
					portrait: { direction: 'right', asymmetric: false },
				})
				project.store.appendSessionEntry({
					sessionId: supervisorSession.sessionId,
					kind: 'tool',
					actor: 'art_supervisor',
					content: {
						message: { ...result, role: 'toolResult', toolName: 'art_inspect' },
					},
				})
				return { reused: false, session: supervisorSession }
			},
		} as unknown as StepExecutionContext
		const run = () =>
			defaultInspectAsset(ctx, workId, volumeId, {
				task: {
					assetId,
					kind: asset.kind,
					baseAssetId: baseAssetId ?? undefined,
				},
				versionId,
				filePath,
				attempt: 1,
				maxAttempts: 1,
				painterSession,
				supervisorSession,
			})
		if (!gated) return run()
		const attempt = createAttempt(project, {
			workId,
			assetId,
			candidateId: versionId,
			groupId: candidate.groupId,
			input: {
				usage: 'choose_outfit',
				assetRevision: candidate.targetRevision,
				upstreamResultRefs: [],
				description: '造型',
				planRevision: '1',
			},
		})
		return duringAttempt(project, attempt, new AbortController(), run)
	}
	return {
		project,
		character,
		draw,
		inspect,
		turns: () => turns,
		async close() {
			project.close()
			await rm(root, { recursive: true, force: true })
		},
	}
}

test('a costume with an identity parent has its own editable portrait; expressions do not', async () => {
	const h = await fixture()
	try {
		const primary = await h.draw()
		await adoptFormalAssetCandidate(h.project, {
			...scope,
			assetId,
			candidateId: primary.candidateId,
		})
		const winter = 'bo/winter/neutral'
		const smile = 'bo/winter/smile'
		for (const kind of ['character', 'expression'] as const) {
			const { candidate } = await registerPainterCandidate(h.project, {
				...scope,
				kind,
				assetId: kind === 'character' ? winter : smile,
				baseAssetId: kind === 'character' ? assetId : winter,
				metadata: { characterId: bo.id },
				imageData: await portrait(kind === 'character' ? 190 : 120),
			})
			expect(await h.inspect(candidate)).toMatchObject({ approved: true })
		}
		const contentId = h.project.store.getAsset(workId, winter)?.currentContent
			?.contentId
		const smileId = h.project.store.getAsset(workId, smile)?.currentContent
			?.contentId
		if (!contentId || !smileId) throw new Error('Missing adopted drawings')
		const original = {
			assetId: winter,
			contentId,
			direction: 'right' as const,
			asymmetric: false,
		}
		expect(h.character().costumeFacings).toEqual([original])
		await expect(
			setCostumeFacing(h.project, {
				...scope,
				facing: { ...original, assetId: smile, contentId: smileId },
			}),
		).rejects.toMatchObject({ code: 'conflict' })
		// Both controls submit from the same pre-refresh archive.
		await Promise.all([
			setCostumeFacing(h.project, {
				...scope,
				field: 'direction',
				facing: { ...original, direction: 'left' },
			}),
			setCostumeFacing(h.project, {
				...scope,
				field: 'asymmetric',
				facing: { ...original, asymmetric: true },
			}),
		])
		expect(h.character().costumeFacings).toEqual([
			{ ...original, direction: 'left', asymmetric: true },
		])
		await setCostumeFacing(h.project, {
			...scope,
			field: 'asymmetric',
			facing: { assetId: winter, contentId, direction: 'right' },
		})
		expect(h.character().costumeFacings).toEqual([
			{ assetId: winter, contentId, direction: 'left' },
		])
	} finally {
		await h.close()
	}
})

test('a single visual inspection registers the adopted image, and a manual unknown survives reuse', async () => {
	const h = await fixture()
	try {
		expect(await h.inspect(await h.draw())).toMatchObject({ approved: true })
		expect(h.turns()).toBe(1)
		const contentId =
			h.project.store.getAsset(workId, assetId)?.currentContent?.contentId ?? ''
		expect(getCostumeFacing(h.character(), assetId, contentId)).toEqual({
			assetId,
			contentId,
			direction: 'right',
			asymmetric: false,
		})
		expect(
			getCostumeFacing(h.character(), 'bo/other', contentId),
		).toBeUndefined()
		await setCostumeFacing(h.project, {
			...scope,
			facing: { assetId, contentId, direction: 'unknown' },
		})
		expect(await h.inspect(await h.draw())).toMatchObject({ approved: true })
		const bible = await resolveInheritedBible(h.project, {
			level: 'work',
			...scope,
		})
		expect(bible.character[0].costumeFacings).toEqual([
			{ assetId, contentId, direction: 'unknown' },
		])
		expect(
			(await resolveInheritedBible(h.project)).character[0].costumeFacings,
		).toBeUndefined()
		const other = await h.draw(120)
		const adopted = await adoptFormalAssetCandidate(h.project, {
			...scope,
			assetId,
			candidateId: other.candidateId,
		})
		expect(
			getCostumeFacing(
				h.character(),
				assetId,
				adopted.currentContent.contentId,
			),
		).toBeUndefined()
		await expect(
			setCostumeFacing(h.project, {
				...scope,
				facing: { assetId, contentId, direction: 'front', asymmetric: true },
			}),
		).rejects.toMatchObject({ code: 'conflict' })
	} finally {
		await h.close()
	}
})

test('gated inspection does not publish until adoption, and never labels a changed candidate file', async () => {
	const h = await fixture()
	try {
		const candidate = await h.draw()
		expect(await h.inspect(candidate, true)).toMatchObject({ approved: true })
		expect(h.character().costumeFacings).toBeUndefined()
		const adopted = await adoptFormalAssetCandidate(h.project, {
			...scope,
			assetId,
			candidateId: candidate.candidateId,
		})
		expect(
			getCostumeFacing(
				h.character(),
				assetId,
				adopted.currentContent.contentId,
			),
		).toMatchObject({ direction: 'right', asymmetric: false })
		const next = await h.draw(190)
		expect(await h.inspect(next, true)).toMatchObject({ approved: true })
		await h.project.writeFile(next.filePath, await portrait(100))
		const changed = await adoptFormalAssetCandidate(h.project, {
			...scope,
			assetId,
			candidateId: next.candidateId,
		})
		expect(
			getCostumeFacing(
				h.character(),
				assetId,
				changed.currentContent.contentId,
			),
		).toBeUndefined()
		expect(h.turns()).toBe(2)
	} finally {
		await h.close()
	}
})

test('selecting an unreviewed alternate never inherits the primary verdict, even with identical bytes', async () => {
	const h = await fixture()
	try {
		const primary = await h.draw(255, [await portrait(255)])
		expect(await h.inspect(primary, true)).toMatchObject({ approved: true })
		const sibling = listAssetCandidates(h.project, workId, assetId).find(
			(candidate) => candidate.candidateId !== primary.candidateId,
		)
		if (!sibling) throw new Error('Missing alternate')
		const { currentContent } = await adoptFormalAssetCandidate(h.project, {
			...scope,
			assetId,
			candidateId: sibling.candidateId,
		})
		expect(h.character().costumeFacings).toBeUndefined()
		const facing = {
			assetId,
			contentId: currentContent.contentId,
			direction: 'left' as const,
			asymmetric: true,
		}
		await setCostumeFacing(h.project, { ...scope, facing })
		expect(
			getCostumeFacing(h.character(), assetId, currentContent.contentId),
		).toEqual(facing)
	} finally {
		await h.close()
	}
})
