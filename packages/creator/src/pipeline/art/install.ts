import { projectFiles } from '@novelive/format/model'
import sharp from 'sharp'
import {
	encodeRedrawUpdate,
	writeAuditedFiles,
} from '../../editor/history/storage'
import { entryOwner } from '../../project/series/ownership'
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
	isDrawnBase,
	outputSize,
	persistRegistry,
	registry,
	resizeProfile,
	scoped,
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

/**
 * 装成立绘基准（视觉设定工作台的定稿/恢复路径）：把候选写进
 * `<characterId>/<costumeId>/neutral` 的资产路径并保证登记条目存在。
 * 与 adopt 的区别：adopt 要求条目已登记（章节换装/编辑器替换，登记由
 * 章节暂存完成），而定稿一张角色卡时该角色的 neutral 往往还没登记——
 * 登记条目本是章节暂存或已删除的 confirmVisual 创建的。这里沿用旧
 * confirmVisual 的语义：条目缺失时按 `assets/characters/<id>.webp` 自建，
 * 已有时覆盖写并把状态转回 drawn（清除 mattingUnavailableIssue）。
 */
export function installBase(ctx: ArtContext, id: string, source: string) {
	return writeRegistry(ctx, async () => {
		const resolved = await registry(ctx)
		const profiles = await readProfiles(ctx.project)
		const existing = resolved.entries.find((entry) => entry.id === id)
		const destination =
			existing?.path ?? scoped(ctx, `assets/characters/${id}.webp`)
		await saveWebp(
			ctx,
			destination,
			await ctx.project.readFile(source),
			outputSize(ctx, true),
			resizeProfile(ctx),
		)
		await recordProfile(
			ctx.project,
			destination,
			profiles[source]?.profile ?? resizeProfile(ctx),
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
		await persistRegistry(ctx, resolved)
		return destination
	})
}
