import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { formatVersion, projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import { afterEach, expect, it } from 'vitest'
import type {
	DirectionReply,
	DirectionSaved,
} from '../../../packages/creator/src/contract/direction'
import {
	activeAssetPath,
	contentRefForBytes,
	createAssetCandidateGroup,
	getAssetCandidate,
	insertAssetCandidate,
} from '../../../packages/creator/src/domain/assets'
import { directionContext } from '../../../packages/creator/src/domain/direction'
import {
	adoptSelectedArt,
	previewSelectedArt,
} from '../../../packages/creator/src/domain/direction/adoption'
import { planDirection } from '../../../packages/creator/src/domain/direction/proposal'
import {
	discardDraft,
	getDraft,
	putDraft,
} from '../../../packages/creator/src/domain/drafts'
import { DomainProject } from '../../../packages/creator/src/domain/project'
import {
	scenePath,
	scope,
	series,
	volume,
	work,
} from '../../fixtures/work-packages/series'

const { workId, volumeId } = scope
const chapterId = 'ch-1',
	sceneId = '12345678'
const original =
	'scene Courtyard\nsource p0001-p0001\n@bg hall/day\n@show ada/dress/neutral left\n: First. #a001\n: Second. #a002\n: Third. #a003\n: Fourth. #a004\n: Unchanged. #a005\n'
const ref = 'ada/dress/neutral'
const registryFile = projectFiles.assetRegistry(scope)
const planFile = 'source/direction/selection.json'
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function fixture(textDraft = false) {
	const dir = await mkdtemp(join(tmpdir(), 'nl-adopt-'))
	const project = await DomainProject.create(join(dir, 'work'), {
		...series,
		formatVersion,
	})
	cleanups.push(async () => {
		project.close()
		await rm(dir, { recursive: true, force: true })
	})
	await project.write(projectFiles.volume(volumeId), {
		...volume,
		formatVersion,
		workIds: [workId],
	})
	await project.write(projectFiles.work(volumeId, workId), {
		...work,
		formatVersion,
	})
	project.store.upsertWork({ workId, volumeId, title: work.title })
	const chapter = project.store.upsertChapter({
		workId,
		volumeId,
		chapterId,
		title: 'Courtyard',
		seq: 1,
	})
	await project.write(projectFiles.chapter(chapter), {
		formatVersion,
		chapterId,
		title: chapter.title,
		cg: [],
		paragraphIds: ['p0001'],
		sceneIds: [sceneId],
	})
	await project.writeFile(scenePath, original)
	const bytes = await sharp({
		create: { width: 2, height: 2, channels: 3, background: 'navy' },
	})
		.webp()
		.toBuffer()
	const entries = [ref, 'hall/day'].map((id, i) => ({
		id,
		path: `images/${i}.webp`,
		type: i ? ('location' as const) : ('character' as const),
		aliases: [],
		status: 'drawn' as const,
	}))
	for (const entry of entries) await project.writeFile(entry.path, bytes)
	await project.write(registryFile, { formatVersion, entries })
	const key = {
		workId,
		kind: 'script' as const,
		ownerId: chapterId,
		baseRevision: chapter.revision,
	}
	const base = [{ sceneId, sourceIds: ['p0001'], nvs: original }]
	if (textDraft)
		putDraft(project, {
			...key,
			content: {
				edits: [
					{
						sceneId,
						edit: {
							kind: 'text',
							lineId: 'a001',
							previous: ': First. #a001',
							next: ': Earlier. #a001',
						},
					},
				],
			},
			baseFields: { chapter: JSON.stringify(base) },
		})
	const request = {
		workId,
		chapterId,
		sceneId,
		fromLineId: 'a001',
		toLineId: 'a004',
		baseRevision: chapter.revision,
		scenes: textDraft
			? [{ ...base[0], nvs: original.replace('First.', 'Earlier.') }]
			: base,
	}
	const { selection, basis } = await directionContext(project, request)
	const needs: DirectionReply['needArt'] = [
		{
			kind: 'cg',
			assetId: 'cg-rain',
			name: 'Rain',
			description: 'Rain',
			reason: 'Opening',
		},
		{
			kind: 'background',
			assetId: 'hall/night',
			baseAssetId: 'hall/day',
			name: 'Night',
			description: 'Night',
			reason: 'Dark',
		},
		{
			kind: 'pose',
			assetId: 'ada/dress/wave',
			baseAssetId: ref,
			name: 'Wave',
			description: 'Wave',
			reason: 'Greeting',
		},
		{
			kind: 'expression',
			assetId: 'ada/dress/smile',
			baseAssetId: ref,
			name: 'Smile',
			description: 'Smile',
			reason: 'Happy',
		},
	]
	const { groups, needArt, reason } = planDirection(selection, basis, {
		reason: 'Scene',
		needArt: needs,
		groups: needs.map(({ kind, assetId, reason }, i) => ({
			reason,
			ops: [
				{
					op: kind === 'pose' ? 'expression' : kind,
					asset: assetId,
					atLineId: `a00${i + 1}`,
					untilLineId: `a00${i + 2}`,
				},
			],
		})),
	})
	const targets: {
		assetId: string
		status: 'ready'
		candidateId: string
		cachePath: string
	}[] = []
	for (const { assetId, baseAssetId } of needArt) {
		const candidateId = `sample-${randomUUID()}`
		const filePath = `candidates/${candidateId}.webp`
		const cachePath = `editor/${candidateId}.webp`
		await project.writeFile(filePath, bytes)
		await project.writeFile(cachePath, bytes)
		const reference = entries.find((entry) => entry.id === baseAssetId)
		insertAssetCandidate(project, {
			candidateId,
			workId,
			groupId: createAssetCandidateGroup(project, workId, [assetId]),
			assetId,
			filePath,
			targetRevision: 0,
			baseAssetId: baseAssetId ?? null,
			baseRef: reference ? contentRefForBytes(reference.path, bytes) : null,
			styleRef: null,
			sessionId: null,
			promptSummary: 'Picture',
			inspectionSummary: null,
			state: 'pending',
			createdAt: Date.now(),
		})
		targets.push({ assetId, candidateId, cachePath, status: 'ready' })
	}
	const binding = { planId: 'plan', revision: 'revision' }
	const input = { ...request, ...binding, groups, basis }
	const plan: DirectionSaved = {
		...input,
		needArt,
		reason,
		art: { ...binding, targets },
	}
	await project.writeFile(planFile, JSON.stringify(needArt))
	const finish = async (ids: string[]) =>
		[
			[
				planFile,
				JSON.stringify(needArt.filter((n) => !ids.includes(n.assetId))),
			],
		] as const
	const adopt = (picked = input) =>
		adoptSelectedArt(
			project,
			picked,
			plan,
			finish,
			new AbortController().signal,
		)
	return { project, key, input, plan, adopt, targets, entries, base }
}

it('previews only bound cache entries and adopts one group without consuming the others or publishing scripts', async () => {
	const { project, key, input, plan, adopt, targets, entries, base } =
		await fixture(true)
	const picked = { ...input, groups: [input.groups[0]] }
	const preview = await previewSelectedArt(project, picked, plan)
	expect(preview.registry.entries).toMatchObject([
		{ id: targets[0].assetId, path: targets[0].cachePath },
	])
	expect(preview.scenes[0].nvs).toContain(`@cg ${targets[0].assetId}`)
	expect(preview.scenes[0].nvs).toContain('Earlier.')
	expect(project.store.listAssets(workId)).toEqual([])
	expect(getDraft(project, key)?.content.edits?.[0].edit.kind).toBe('text')
	expect(await adopt(picked)).toEqual({
		...preview,
		pendingMaterialization: false,
	})
	expect(getDraft(project, key)).toMatchObject({
		content: { scenes: preview.scenes },
		baseFields: { chapter: JSON.stringify(base) },
	})
	expect((await project.readFile(scenePath)).toString()).toBe(original)
	expect((await project.read(registryFile)).entries.slice(0, 2)).toEqual(
		entries,
	)
	expect(JSON.parse((await project.readFile(planFile)).toString())).toEqual(
		plan.needArt.slice(1),
	)
	for (const target of targets.slice(1)) {
		expect(
			getAssetCandidate(project, target.candidateId, 'sample')?.state,
		).toBe('pending')
		expect(project.store.getAsset(workId, target.assetId)).toBeUndefined()
	}
	discardDraft(project, key)
	expect(getDraft(project, key)).toBeNull()
	expect(project.store.getAsset(workId, targets[0].assetId)?.status).toBe(
		'drawn',
	)
})

it('requires a successful preview of precisely these groups and this plan revision in the open project', async () => {
	const { project, key, input, plan, adopt } = await fixture()
	const first = { ...input, groups: input.groups.slice(0, 1) }
	await expect(adopt(first)).rejects.toThrow('重新预览')
	await previewSelectedArt(project, first, plan)
	await expect(adopt()).rejects.toThrow('重新预览')
	await expect(
		adopt({ ...input, groups: input.groups.slice(1, 2) }),
	).rejects.toThrow('重新预览')
	await previewSelectedArt(project, input, plan)
	await expect(adopt(first)).rejects.toThrow('重新预览')
	plan.art.revision = 'redrawn'
	await expect(
		adopt({ ...input, revision: plan.art.revision }),
	).rejects.toThrow('重新预览')
	expect(getDraft(project, key)).toBeNull()
	expect(project.store.listAssets(workId)).toEqual([])
})

it('returns the committed draft when an image cannot be delivered and recovers the file on reopen', async () => {
	const { project, key, input, plan, adopt, targets } = await fixture()
	const picked = { ...input, groups: [input.groups[0]] }
	const preview = await previewSelectedArt(project, picked, plan)
	const { assetId, candidateId, cachePath } = targets[0]
	const path = activeAssetPath(volumeId, workId, assetId)
	const destination = join(project.root, path)
	// Block the actual rename after the absence check, even when running as root.
	project.database.function('block_delivery', () => {
		mkdirSync(destination, { recursive: true })
		return null
	})
	project.database.exec(
		'CREATE TEMP TRIGGER block_image AFTER INSERT ON asset BEGIN SELECT block_delivery(); END',
	)
	expect(await adopt(picked)).toEqual({
		...preview,
		pendingMaterialization: true,
	})
	expect(getDraft(project, key)?.content.scenes).toEqual(preview.scenes)
	expect(getAssetCandidate(project, candidateId)?.state).toBe('adopted')
	expect(
		project.database.prepare('SELECT path FROM file_write_intent').all(),
	).toEqual([{ path }])
	project.close()
	await rm(destination, { recursive: true })
	const reopened = await DomainProject.open(project.root)
	try {
		expect(await reopened.readFile(path)).toEqual(
			await reopened.readFile(cachePath),
		)
		expect(getDraft(reopened, key)?.content.scenes).toEqual(preview.scenes)
	} finally {
		reopened.close()
	}
})

it('publishes new private image IDs together to the registry, preserving every original entry', async () => {
	const { project, adopt, entries, targets, input, plan } = await fixture()
	await previewSelectedArt(project, input, plan)
	const { scenes } = await adopt()
	const registry = await project.read(registryFile)
	expect(registry.entries.slice(0, 2)).toEqual(entries)
	expect(registry.entries.slice(2).map((e) => e.type)).toEqual([
		'cg',
		'variant',
		'expression',
		'expression',
	])
	for (const { assetId, candidateId } of targets) {
		expect(scenes[0].nvs).toContain(assetId)
		expect(getAssetCandidate(project, candidateId)?.state).toBe('adopted')
		const path = activeAssetPath(volumeId, workId, assetId)
		expect(await project.exists(path)).toBe(true)
		expect(registry.entries.find((entry) => entry.id === assetId)?.path).toBe(
			path,
		)
	}
})

it('rolls back the first promotion, all file intents and the draft if the second image fails', async () => {
	const { project, key, adopt, targets, entries, plan, input } = await fixture()
	await previewSelectedArt(project, input, plan)
	project.database.exec(
		`CREATE TEMP TRIGGER fail_second BEFORE INSERT ON asset WHEN (SELECT COUNT(*) FROM asset) = 1 BEGIN SELECT RAISE(ABORT, 'second image failed'); END`,
	)
	await expect(adopt()).rejects.toThrow('second image failed')
	expect(getDraft(project, key)).toBeNull()
	expect(project.store.listAssets(workId)).toEqual([])
	expect((await project.read(registryFile)).entries).toEqual(entries)
	expect(JSON.parse((await project.readFile(planFile)).toString())).toEqual(
		plan.needArt,
	)
	for (const { assetId, candidateId } of targets) {
		expect(getAssetCandidate(project, candidateId, 'sample')?.state).toBe(
			'pending',
		)
		expect(
			await project.exists(activeAssetPath(volumeId, workId, assetId)),
		).toBe(false)
	}
})

it('rechecks the exact draft at commit even when the chapter revision has not advanced', async () => {
	const { project, key, input, plan, entries, targets } = await fixture(true)
	await previewSelectedArt(project, input, plan)
	const newer = {
		scenes: [
			{ ...input.scenes[0], nvs: original.replace('Second.', 'New text.') },
		],
	}
	await expect(
		adoptSelectedArt(
			project,
			input,
			plan,
			async () => {
				putDraft(project, { ...key, content: newer })
				return [[planFile, null]]
			},
			new AbortController().signal,
		),
	).rejects.toThrow('草稿已改变')
	expect(getDraft(project, key)?.content).toEqual(newer)
	expect(await project.exists(planFile)).toBe(true)
	expect((await project.read(registryFile)).entries).toEqual(entries)
	expect(project.store.listAssets(workId)).toEqual([])
	for (const target of targets)
		expect(
			getAssetCandidate(project, target.candidateId, 'sample')?.state,
		).toBe('pending')
})

it('does not overwrite a newer draft or accept re-bound, duplicated or unready groups', async () => {
	const { project, key, input, plan, adopt } = await fixture()
	await previewSelectedArt(project, input, plan)
	const newer = putDraft(project, {
		...key,
		content: {
			scenes: [
				{ ...input.scenes[0], nvs: original.replace('Second.', 'Changed.') },
			],
		},
	})
	await expect(adopt()).rejects.toThrow('草稿已改变')
	const group = input.groups[0]
	for (const groups of [
		[group, group],
		[{ ...group, artId: input.groups[1].artId }],
		[{ ...group, ops: input.groups[1].ops }],
	]) {
		await expect(
			previewSelectedArt(project, { ...input, groups }, plan),
		).rejects.toThrow('提案不一致')
		await expect(adopt({ ...input, groups })).rejects.toThrow('提案不一致')
	}
	plan.art.targets[0].candidateId = plan.art.targets[1].candidateId
	await expect(previewSelectedArt(project, input, plan)).rejects.toThrow(
		'候选图已改变',
	)
	plan.art.targets[0].status = 'drawing'
	await expect(previewSelectedArt(project, input, plan)).rejects.toThrow(
		'先画好',
	)
	expect(getDraft(project, key)).toEqual(newer)
	expect(project.store.listAssets(workId)).toEqual([])
})
