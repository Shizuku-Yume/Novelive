/**
 * Quality-artifact copying for the evaluation harness: copies scripts,
 * previews, bible documents and asset registries of one finished sample
 * into the run output directory, mirroring the project layout so the run
 * directory stays relocatable and comparable. Everything here is
 * deterministic and offline.
 */
import type { Dirent } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { projectFiles } from '@novelive/format/model'
import { isFsError } from '../../packages/creator/src/fs-error'
import type { QualityArtifacts } from './types'

/* ------------------------------------------------------------------ *
 * Artifact copying
 * ------------------------------------------------------------------ */

async function copyIfExists(
	source: string,
	target: string,
): Promise<string | null> {
	try {
		await mkdir(join(target, '..'), { recursive: true })
		await copyFile(source, target)
		return target
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return null
		throw error
	}
}

async function listRecursive(dir: string): Promise<string[]> {
	const out: string[] = []
	async function walk(current: string, prefix: string) {
		let entries: Dirent[]
		try {
			entries = await readdir(current, { withFileTypes: true })
		} catch (error) {
			if (isFsError(error, 'ENOENT')) return
			throw error
		}
		for (const entry of entries) {
			const relative = prefix ? `${prefix}/${entry.name}` : entry.name
			if (entry.isDirectory()) await walk(join(current, entry.name), relative)
			else if (entry.isFile()) out.push(relative)
		}
	}
	await walk(dir, '')
	return out.sort()
}

/**
 * Copies the quality artifacts of one sample into
 * `<outDir>/<sampleId>/artifacts/`:
 * - `scripts/<chapterId>.nvs` — every scene of the chapter concatenated, or
 *   `source/production/<chapterId>/draft.nvs` when staging has not written scene files yet
 * - `previews/<chapterId>.json` — chapter preview documents
 * - `bible/…` — every bible document of every scope (series, volume, work)
 *   plus the glossaries, mirroring the project's scoped layout
 * - `assets/…` — asset-registry.json copies per scope
 * - `bible-manifest.json` / `asset-manifest.json` — lists of copied files
 *
 * Returned paths are relative to `outDir` so report.json stays relocatable.
 */
export async function copyArtifacts(
	projectDir: string,
	volumeId: string,
	workId: string,
	chapterIds: readonly string[],
	sampleOutDir: string,
	outDir: string,
): Promise<QualityArtifacts> {
	const artifactsDir = join(sampleOutDir, 'artifacts')
	const rel = (absolute: string) => absolute.slice(outDir.length + 1)

	const scripts: Record<string, string | null> = {}
	for (const chapterId of chapterIds) {
		const ref = { volumeId, workId, chapterId }
		let sceneIds: string[] = []
		let raw: string
		try {
			raw = await readFile(
				join(projectDir, projectFiles.chapter(ref).path),
				'utf8',
			)
		} catch (error) {
			// A missing chapter document means staging never wrote scenes for
			// the chapter; the draft fallback below handles that case. Any
			// other read failure propagates.
			if (!isFsError(error, 'ENOENT')) throw error
			raw = ''
		}
		if (raw !== '') {
			const chapter: unknown = JSON.parse(raw)
			if (
				chapter !== null &&
				typeof chapter === 'object' &&
				'sceneIds' in chapter &&
				Array.isArray(chapter.sceneIds) &&
				chapter.sceneIds.every((scene) => typeof scene === 'string')
			)
				sceneIds = chapter.sceneIds as string[]
		}
		const parts: string[] = []
		for (const sceneId of sceneIds) {
			try {
				parts.push(
					await readFile(
						join(projectDir, projectFiles.scene(ref, sceneId)),
						'utf8',
					),
				)
			} catch (error) {
				if (!isFsError(error, 'ENOENT')) throw error
			}
		}
		if (parts.length === 0) {
			try {
				const draft = await readFile(
					join(projectDir, 'source', 'production', chapterId, 'draft.nvs'),
					'utf8',
				)
				if (draft.trim().length > 0) parts.push(draft)
			} catch (error) {
				if (!isFsError(error, 'ENOENT')) throw error
			}
		}
		if (parts.length === 0) {
			scripts[chapterId] = null
			continue
		}
		const target = join(artifactsDir, 'scripts', `${chapterId}.nvs`)
		await mkdir(join(target, '..'), { recursive: true })
		await writeFile(target, parts.join('\n\n'))
		scripts[chapterId] = rel(target)
	}

	const previews: Record<string, string | null> = {}
	for (const chapterId of chapterIds) {
		const copied = await copyIfExists(
			join(projectDir, projectFiles.preview(chapterId).path),
			join(artifactsDir, 'previews', `${chapterId}.json`),
		)
		previews[chapterId] = copied === null ? null : rel(copied)
	}

	// Bible and asset registries exist at three scopes: series (project
	// root), volume, and work. Copy whatever exists at each scope.
	const scopes = [
		{ prefix: '', dir: projectDir },
		{
			prefix: `volumes/${volumeId}/`,
			dir: join(projectDir, 'volumes', volumeId),
		},
		{
			prefix: `volumes/${volumeId}/works/${workId}/`,
			dir: join(projectDir, 'volumes', volumeId, 'works', workId),
		},
	]

	const bibleFiles: string[] = []
	for (const { prefix, dir } of scopes) {
		for (const file of await listRecursive(join(dir, 'bible'))) {
			const copied = await copyIfExists(
				join(dir, 'bible', file),
				join(artifactsDir, 'bible', `${prefix}bible`, file),
			)
			if (copied !== null) bibleFiles.push(rel(copied))
		}
		const glossary = await copyIfExists(
			join(dir, 'glossary.json'),
			join(artifactsDir, 'bible', `${prefix}glossary.json`),
		)
		if (glossary !== null) bibleFiles.push(rel(glossary))
	}
	let bibleManifest: string | null = null
	if (bibleFiles.length > 0) {
		const manifestPath = join(artifactsDir, 'bible-manifest.json')
		await mkdir(artifactsDir, { recursive: true })
		await writeFile(manifestPath, `${JSON.stringify(bibleFiles, null, '\t')}\n`)
		bibleManifest = rel(manifestPath)
	}

	const assetFiles: string[] = []
	for (const { prefix, dir } of scopes) {
		const copied = await copyIfExists(
			join(dir, 'assets', 'asset-registry.json'),
			join(artifactsDir, 'assets', `${prefix}asset-registry.json`),
		)
		if (copied !== null) assetFiles.push(rel(copied))
	}
	let assetManifest: string | null = null
	if (assetFiles.length > 0) {
		const manifestPath = join(artifactsDir, 'asset-manifest.json')
		await mkdir(artifactsDir, { recursive: true })
		await writeFile(manifestPath, `${JSON.stringify(assetFiles, null, '\t')}\n`)
		assetManifest = rel(manifestPath)
	}

	return { scripts, bibleManifest, assetManifest, previews }
}
