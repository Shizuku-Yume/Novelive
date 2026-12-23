import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import type { CommandOutput } from '../../packages/creator/src/contract'
import type { ArtImageEngine } from '../../packages/creator/src/crew'
import {
	type DomainProject,
	registerPainterCandidate,
} from '../../packages/creator/src/domain'
import { createReplayFetch } from '../../packages/creator/src/replay'
import {
	type Harness,
	noChapterModel,
	prepareVisualResult,
	volumeId,
} from './crew-decisions'
import { kernelSse, textSse } from './kernel-sse'
import { workA as workId } from './work-packages/series'

export { volumeId, workId }
export const chapterId = 'ch-1'
export const sceneId = '12345678'
export const ref = { workId, volumeId, chapterId }
export async function scene(p: DomainProject, lines: string, ch = chapterId) {
	await p.writeFile(
		projectFiles.scene({ ...ref, chapterId: ch }, sceneId),
		`scene 庭院\nsource p0001-p0001\n\n${lines}\n`,
	)
}
export const picture = async (color: string) =>
	sharp({ create: { width: 160, height: 90, channels: 3, background: color } })
		.png()
		.toBuffer()
export function requireFormalWrite(
	result: CommandOutput<'bibleAssets.replaceUpload'>,
) {
	if (!('asset' in result))
		throw new Error('预期正式写入，却只收到了既有认领回执。')
	return result
}
export const upload = async (
	h: Harness,
	assetId: string,
	color: string,
	revision = 0,
	kind: 'cg' | 'location' | 'character' | 'expression' = 'cg',
) =>
	h
		.call('bibleAssets.replaceUpload', {
			workId,
			assetId,
			anchorId: kind === 'cg' ? chapterId : assetId.split('/')[0],
			targetRevision: revision,
			kind,
			dataBase64: (await picture(color)).toString('base64'),
		})
		.then(requireFormalWrite)
export async function adoptStyledCharacter(
	h: Harness,
	p: DomainProject,
	assetId: string,
	color: string,
	characterId: string,
) {
	let styleRef = p.store.getAsset(workId, 'main_visual')?.currentContent
	if (!styleRef) {
		const style = await prepareVisualResult({ project: p, workId, volumeId })
		styleRef = (
			await h
				.call('bibleAssets.adoptCandidate', {
					workId,
					assetId: 'main_visual',
					candidateId: style.candidate.candidateId,
					targetRevision: style.asset.revision,
				})
				.then(requireFormalWrite)
		).currentContent
	}
	if (!styleRef) throw new Error('测试画风未正式采用')
	const candidate = await registerPainterCandidate(p, {
		workId,
		volumeId,
		assetId,
		kind: 'character',
		styleRef,
		metadata: { characterId },
		depicts: { characters: [characterId] },
		imageData: await picture(color),
	})
	return h
		.call('bibleAssets.adoptCandidate', {
			workId,
			assetId,
			candidateId: candidate.candidate.candidateId,
			targetRevision: candidate.asset.revision,
		})
		.then(requireFormalWrite)
}
export function pending(
	p: DomainProject,
	assetId: string,
	chapter = chapterId,
) {
	return p.store.upsertAsset({
		workId,
		assetId,
		kind: 'cg',
		scopeId: workId,
		scopeLevel: 'work',
		status: 'pending',
		filePath: `assets/${assetId}.webp`,
		metadata: {
			chapterId: chapter,
			description: `雨后石桥的近景 · ${assetId}`,
		},
	})
}
export async function plan(
	h: Harness,
	p: DomainProject,
	options: { paint?: boolean; inspect?: boolean; gate?: boolean } = {},
) {
	if (!p.store.getAsset(workId, 'main_visual')?.currentContent)
		await prepareVisualResult({ project: p, workId, volumeId })
	await h.call('workflow.applyPreset', { workId, preset: 'full_auto' })
	return h.call('workflow.update', {
		workId,
		scopeKind: 'work',
		steps: [
			...noChapterModel.filter((s) => s.stepId !== 'chapter_paint'),
			{ stepId: 'outline', role: 'archivist', enabled: true, gate: 'auto' },
			{
				stepId: 'first_chapter_visual',
				role: 'painter',
				enabled: true,
				gate: 'auto',
			},
			{
				stepId: 'chapter_paint',
				role: 'painter',
				enabled: options.paint ?? true,
				maxRetries: 0,
				gate: 'auto',
			},
			{
				stepId: 'chapter_inspect',
				role: 'art_supervisor',
				enabled: options.inspect ?? false,
				gate: 'auto',
			},
			{
				stepId: 'ch1_playtest',
				role: 'producer',
				enabled: true,
				gate: options.gate ? 'manual' : 'auto',
			},
		],
	})
}
export async function failure(h: Harness, assetId: string) {
	const { items } = await h.call('crew.items', { workId })
	const item = items.find(
		(i) => i.sourceKind === 'asset_failure' && i.target.id === assetId,
	)
	if (!item?.failedAttemptId || typeof item.target.revision !== 'number')
		throw new Error('找不到单图失败：' + JSON.stringify(items))
	return {
		item,
		binding: {
			workId,
			itemId: item.itemId,
			failedAttemptId: item.failedAttemptId,
			assetId,
			expectedRevision: item.target.revision,
		},
	}
}
export async function start(h: Harness) {
	await h.call('crew.start', { workId })
	return h.idle()
}

export type ResponseKind = 'refuse' | 'draw' | 'unknown'
// 只替换离线提供方的 HTTP 边界。角色、工具、技术检查、正式写入、队列和事件都走注册表运行时。
export function artTransport(
	p: DomainProject,
	mode: 'record' | 'strict',
	choose: (prompt: string) => ResponseKind = () => 'refuse',
	before?: (
		prompt: string,
		references: Parameters<ArtImageEngine['renderImage']>[0]['references'],
	) => Promise<void>,
	transparent = false,
) {
	const requests: string[] = []
	const fetchImage = createReplayFetch({
		mode,
		directory: join(p.root, '..', '..', 'image-cassette'),
		normalizeIds: true,
		rebindIds: true,
		fetch: async (input, init) => {
			if (mode === 'strict') throw new Error('图片严格回放不得访问网络')
			const body = (await new Request(input, init).json()) as {
				prompt: string
				width: number
				height: number
			}
			const kind = choose(body.prompt)
			if (kind !== 'draw') return Response.json({ kind })
			const bytes = await sharp({
				create: {
					width: body.width,
					height: body.height,
					channels: transparent ? 4 : 3,
					background: transparent ? '#00000000' : '#598db7',
				},
			})
				.composite(
					transparent
						? [
								{
									input: {
										create: {
											width: Math.floor(body.width / 2),
											height: Math.floor(body.height * 0.8),
											channels: 4,
											background: '#598db7',
										},
									},
									gravity: 'south',
								},
							]
						: [],
				)
				.png()
				.toBuffer()
			return Response.json({ kind, bytes: bytes.toString('base64') })
		},
	})
	const imageEngine: ArtImageEngine = {
		postprocessEnabled: false,
		async renderImage(req) {
			requests.push(req.prompt)
			await before?.(req.prompt, req.references)
			req.signal?.throwIfAborted()
			const result = await fetchImage(
				'https://offline.invalid/v1/images/generations',
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						model: 'gallery',
						prompt: req.prompt,
						width: req.width,
						height: req.height,
					}),
				},
			)
			const response = (await result.json()) as {
				kind: ResponseKind
				bytes?: string
			}
			if (response.kind === 'unknown') {
				req.onAccepted('pending-remote')
				throw new Error('服务已受理，回执不可见。')
			}
			if (response.kind === 'refuse')
				return {
					bytes: Buffer.alloc(0),
					refusal: true,
					refusalReason: '模型明确拒绝当前画面。',
				}
			if (!response.bytes) throw new Error('没有回放到图像字节。')
			return {
				bytes: Buffer.from(response.bytes, 'base64'),
				mimeType: 'image/png',
			}
		},
	}
	return { imageEngine, requests }
}

export function assistant(_n: number, raw: string) {
	const body = JSON.parse(raw) as {
		messages: { role: string; content: unknown }[]
	}
	const last = body.messages.at(-1)
	if (last?.role === 'tool') return textSse('已记录本次工具结果。')
	const text = JSON.stringify(last?.content ?? '')
	const id = text.match(/cg-[a-z0-9-]+/u)?.[0]
	if (text.includes('新构图本身'))
		return textSse('改用雨幕中的远景石桥，保留提灯与人物轮廓。')
	if (id && text.includes('art_paint')) return paint(id)
	return textSse('已核对庭院。')
}
export function paint(assetId: string) {
	return kernelSse('art_paint', {
		assetId,
		kind: 'cg',
		subject: `雨后石桥 · ${assetId}`,
		pose: '提灯沿桥边缓行',
		mood: '平静清澈',
	})
}
export function inspect(
	assetId: string,
	versionId?: string,
	verdict: 'pass' | 'desensitize_proposal' = 'desensitize_proposal',
) {
	const detail = { pass: true, reason: '符合画面说明。' }
	return kernelSse('art_inspect', {
		assetId,
		versionId,
		verdict,
		scores: { identity: 1, anchors: 1, description: 1, style: 1, artifacts: 1 },
		styleItems: {
			lineWeight: detail,
			skin: detail,
			shadowDepth: detail,
			fragmentTexture: detail,
		},
		failedChecks: [],
		...(verdict === 'pass'
			? { feedback: '画面符合设定。' }
			: {
					feedback: '请调整视觉构图。',
					desensitizeProposal: {
						reason: '近景不易辨认',
						originalVisual: '石桥近景',
						proposedVisual: '调整为带灯笼的远景',
					},
				}),
	})
}
