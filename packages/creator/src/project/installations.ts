import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { optionalFile } from './series/resolve'

export type InstalledWork = {
	workId: string
	version: number
	title: string
	installation: string
	chapters: number
	published: number
	playableCount: number
}

export const installationsDirectory = (dataDir: string) =>
	join(dataDir, 'installed-works')

/** 已导入的作品包；每个 `installation` 都是一份解开的工程目录。 */
export async function readInstallations(
	dataDir: string,
): Promise<InstalledWork[]> {
	const saved = await optionalFile(() =>
		readFile(join(installationsDirectory(dataDir), 'library.json'), 'utf8'),
	)
	return saved ? JSON.parse(saved) : []
}
