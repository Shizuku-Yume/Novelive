import { projectFiles, type Style } from '@novelive/format/model'
import sharp from 'sharp'
import {
	encodeRedrawUpdate,
	writeAuditedFiles,
} from '../../editor/history/storage'
import { entryOwner, persistOwnedEntries } from '../../project/series/ownership'
import {
	type Profile,
	postprocess,
	profileStatePath,
	readProfiles,
	recordProfile,
} from '../postprocess'
import type { Dimensions } from './check'
import {
	type ArtContext,
	type Candidate,
	isDrawnBase,
	outputSize,
	persistRegistry,
	registry,
	resizeProfile,
	scoped,
	type VisualCandidates,
	writeRegistry,
} from './production'

export async function saveWebp(
	ctx: ArtContext,
	path: string,
	png: Buffer,
	size: Dimensions,
	profile: Profile,
) {
	const target = { width: size.width, height: size.height }
	let image = sharp(png)
	const applied = profile
	if (profile.mode !== 'off') {
		image = sharp(
			await postprocess(
				png,
				{ ...profile, target, fit: 'cover' },
				{ signal: ctx.options.signal },
			),
		)
	}
	if (applied.mode === 'off')
		image.resize({ ...target, fit: 'cover', kernel: 'lanczos3' })
	const bytes = await image
		.webp({ quality: 90, lossless: ctx.options.lossless })
		.toBuffer()
	ctx.options.signal?.throwIfAborted()
	await ctx.project.writeFile(path, bytes)
	return applied
}

export function adopt(
	ctx: ArtContext,
	id: string,
	source: string,
	commit = (files: Map<string, string | Uint8Array>) =>
		writeAuditedFiles(ctx.project, files, () => {}, true),
) {
	return writeRegistry(ctx, async () => {
		const resolved = await registry(ctx)
		const entry = resolved.entries.find((item) => item.id === id)
		if (!entry) throw new Error(`Unregistered asset: ${id}`)
		const profiles = await readProfiles(ctx.project)
		const profile = isDrawnBase(entry)
			? (profiles[entry.path]?.profile ?? resizeProfile(ctx))
			: (profiles[source]?.profile ?? resizeProfile(ctx))
		const files = new Map<string, string | Uint8Array>([
			[entry.path, await ctx.project.readFile(source)],
			[
				profileStatePath,
				encodeRedrawUpdate({
					kind: 'profile',
					imagePath: entry.path,
					profile,
				}),
			],
		])
		if (entry.status !== 'drawn' || entry.mattingUnavailableIssue) {
			const scope = await entryOwner(
				ctx.project,
				ctx.options.readScope ?? ctx.scope,
				ctx.scope,
				projectFiles.assetRegistry,
				id,
			)
			files.set(
				projectFiles.assetRegistry(scope).path,
				encodeRedrawUpdate({
					kind: 'registry',
					assetId: id,
					imagePath: entry.path,
				}),
			)
		}
		await commit(files)
		return entry.path
	})
}

export async function confirmVisual(
	ctx: ArtContext,
	style: Style,
	pool: VisualCandidates,
	selection: {
		mainVisualId: string
		supplementalIds: readonly string[]
		characters: readonly {
			characterId: string
			costumeId: string
			candidateId: string
		}[]
	},
) {
	const find = (candidates: readonly Candidate[], id: string) => {
		const match = candidates.find((candidate) => candidate.id === id)
		if (!match) throw new Error(`Unknown visual candidate: ${id}`)
		return match.cachePath
	}
	if (
		selection.supplementalIds.length > 2 ||
		new Set(selection.supplementalIds).size !==
			selection.supplementalIds.length ||
		selection.supplementalIds.includes(selection.mainVisualId) ||
		selection.characters.length !== pool.characters.length
	)
		throw new Error('Invalid visual selection')
	const main = find(pool.mainVisuals, selection.mainVisualId)
	const supplemental = selection.supplementalIds.map((id) =>
		find(pool.supplemental, id),
	)
	const costumes = pool.characters.map(
		({ characterId, costumeId, candidates }) => {
			const matches = selection.characters.filter(
				(item) =>
					item.characterId === characterId && item.costumeId === costumeId,
			)
			if (matches.length !== 1)
				throw new Error(`Select a candidate for ${characterId}/${costumeId}`)
			return {
				id: `${characterId}/${costumeId}/neutral`,
				path: find(candidates, matches[0].candidateId),
			}
		},
	)
	const references: NonNullable<Style['references']> = []
	const styleScope = await entryOwner(
		ctx.project,
		ctx.options.readScope ?? ctx.scope,
		ctx.scope,
		projectFiles.style,
		style.id,
	)
	for (const [i, source] of [main, ...supplemental].entries()) {
		const path = projectFiles
			.style(styleScope)
			.path.replace(
				'bible/style.json',
				i === 0
					? 'assets/style/main-visual.webp'
					: `assets/style/supplemental-${i}.webp`,
			)
		await saveWebp(
			ctx,
			path,
			await ctx.project.readFile(source),
			outputSize(ctx, false),
			resizeProfile(ctx),
		)
		await writeRegistry(ctx, async () => {
			const profile = (await readProfiles(ctx.project))[source]?.profile
			await recordProfile(ctx.project, path, profile ?? resizeProfile(ctx))
		})
		references.push({
			path,
			description: i === 0 ? '主视觉' : '补充画风参考',
		})
	}
	await writeRegistry(ctx, async () => {
		const resolved = await registry(ctx)
		const profiles = await readProfiles(ctx.project)
		for (const { id, path } of costumes) {
			const existing = resolved.entries.find((entry) => entry.id === id)
			const destination =
				existing?.path ?? scoped(ctx, `assets/characters/${id}.webp`)
			await saveWebp(
				ctx,
				destination,
				await ctx.project.readFile(path),
				outputSize(ctx, true),
				resizeProfile(ctx),
			)
			await recordProfile(
				ctx.project,
				destination,
				profiles[path]?.profile ?? resizeProfile(ctx),
			)
			if (existing) {
				existing.status = 'drawn'
				delete existing.mattingUnavailableIssue
			} else
				resolved.entries.push({
					id,
					path: destination,
					type: 'character',
					status: 'drawn',
					aliases: [],
				})
		}
		await persistRegistry(ctx, resolved)
	})
	// 写入真实参考图后，纯文字兜底的标记不再成立：noReferenceImage 移除
	// （不是置 false，见 bible.ts 的字段注释）；kind 'none' 的来源同样不
	// 再成立（本条目不携带任何「没有参考图」语义），library/illustration/
	// sample 来源原样保留——确认主视觉替换的是参考图，不改画风出处。
	const { noReferenceImage: _dropped, source, ...rest } = style
	const chosen: Style = {
		...rest,
		...(source && source.kind !== 'none' ? { source } : {}),
		status: 'confirmed',
		references,
	}
	await writeRegistry(ctx, () =>
		persistOwnedEntries(
			ctx.project,
			ctx.options.readScope ?? ctx.scope,
			ctx.scope,
			projectFiles.style,
			[chosen],
		),
	)
	return chosen
}
