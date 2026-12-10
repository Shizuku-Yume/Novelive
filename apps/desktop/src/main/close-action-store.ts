import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CloseAction } from '@novelive/creator/contract'

const validActions: Record<string, CloseAction> = {
	ask: 'ask',
	tray: 'tray',
	quit: 'quit',
}

export function closeActionFile(dir: string) {
	return join(dir, 'close-action')
}

export function parseCloseAction(value: unknown): CloseAction | undefined {
	return typeof value === 'string' ? validActions[value] : undefined
}

export function loadPersistedCloseAction(dir: string): CloseAction {
	try {
		const raw = readFileSync(closeActionFile(dir), 'utf8').trim()
		return validActions[raw] ?? 'ask'
	} catch {
		return 'ask'
	}
}

export async function persistCloseAction(
	dir: string,
	action: CloseAction,
): Promise<void> {
	await mkdir(dir, { recursive: true })
	const file = closeActionFile(dir)
	await writeFile(`${file}.tmp`, action, 'utf8')
	await rename(`${file}.tmp`, file)
}
