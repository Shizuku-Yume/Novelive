import { randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import type { ImageJobResult } from '@novelive/format/model'
import { isFsError } from '../../fs-error'
import {
	artifactDigest,
	commitProductionCheckpoint,
	type ProductionAttempt,
} from '../../project/production-checkpoint'
import { readProfiles, recordProfile } from '../postprocess'
import type { Dimensions } from './check'
import { placeholder } from './check'
import { saveWebp } from './install'
import {
	type ArtContext,
	configuredProfile,
	persistRegistry,
	registry,
	resizeProfile,
	scoped,
	stageRegistry,
	update,
	writeRegistry,
} from './production'
import type { VisualAudit } from './review'

export async function savePlaceholder(
	ctx: ArtContext,
	id: string,
	issue: string,
	reason?: 'matting_unavailable',
): Promise<Extract<ImageJobResult, { status: 'placeholder' }>> {
	const entry = (await registry(ctx)).entries.find((item) => item.id === id)
	if (!entry) throw new Error(`Unregistered asset: ${id}`)
	const family =
		entry.type === 'character' || entry.type === 'expression'
			? 'character'
			: entry.type === 'cg'
				? 'cg'
				: 'location'
	const bytes = await placeholder(family)
	ctx.options.signal?.throwIfAborted()
	await ctx.project.writeFile(entry.path, bytes)
	await writeRegistry(ctx, () =>
		update(ctx, entry.id, 'placeholder', reason ? issue : undefined),
	)
	return { status: 'placeholder', issue, ...(reason ? { reason } : {}) }
}

export async function persistAttentionCandidates(
	ctx: ArtContext,
	assetId: string,
	candidates: readonly { png: Buffer; audit: VisualAudit }[],
	output: Dimensions,
) {
	const persisted: { id: string; path: string }[] = []
	for (const [position, candidate] of candidates.entries()) {
		// The rank prefix keeps the directory listing best-first even after
		// the paint session that wrote the files is gone.
		const id = `${String(position + 1).padStart(2, '0')}-${randomUUID()}`
		const path = scoped(ctx, `candidates/attention/${assetId}/${id}.webp`)
		const profile = await saveWebp(
			ctx,
			path,
			candidate.png,
			output,
			configuredProfile(ctx),
		)
		await writeRegistry(ctx, () => recordProfile(ctx.project, path, profile))
		persisted.push({ id, path })
	}
	return persisted
}

export async function attentionCandidates(ctx: ArtContext, assetId: string) {
	const directory = join(
		ctx.project.root,
		scoped(ctx, `candidates/attention/${assetId}`),
	)
	try {
		const files = await readdir(directory)
		return files
			.filter((file) => file.endsWith('.webp'))
			.sort()
			.map((file) => ({
				id: file.replace(/\.webp$/, ''),
				path: scoped(ctx, `candidates/attention/${assetId}/${file}`),
			}))
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return []
		throw error
	}
}

export function pickCandidate(
	ctx: ArtContext,
	assetId: string,
	candidateId: string,
	attempt?: ProductionAttempt,
) {
	return writeRegistry(ctx, async () => {
		const candidates = await attentionCandidates(ctx, assetId)
		const picked = candidates.find(({ id }) => id === candidateId)
		if (!picked) throw new Error(`Unknown attention candidate: ${candidateId}`)
		const resolved = await registry(ctx)
		const entry = resolved.entries.find((item) => item.id === assetId)
		if (!entry) throw new Error(`Unregistered asset: ${assetId}`)
		if (entry.status !== 'needs_attention')
			throw new Error(`Asset is not waiting for a pick: ${assetId}`)
		const profiles = await readProfiles(ctx.project)
		const profile = profiles[picked.path]?.profile ?? resizeProfile(ctx)
		const content = await ctx.project.readFile(picked.path)
		entry.status = 'drawn'
		delete entry.mattingUnavailableIssue
		if (attempt) {
			const files = new Map<string, string | Uint8Array>([
				[entry.path, content],
			])
			await recordProfile(
				{
					readFile: (path) => ctx.project.readFile(path),
					writeFile: async (path, value) => {
						files.set(path, value)
					},
				},
				entry.path,
				profile,
			)
			await stageRegistry(ctx, resolved, files)
			await commitProductionCheckpoint(
				ctx.project,
				attempt,
				artifactDigest(content),
				files,
				{ stage: 'pick', candidateId, assetPath: entry.path },
			)
		} else {
			await ctx.project.writeFile(entry.path, content)
			await recordProfile(ctx.project, entry.path, profile)
			await persistRegistry(ctx, resolved)
		}
		return entry.path
	})
}
