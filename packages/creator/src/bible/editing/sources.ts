import { createHash } from 'node:crypto'
import { projectFiles } from '@novelive/format/model'
import type { Bible } from '../patch'

type Kind = keyof Bible
const scope = { level: 'series' } as const

export function sourceRevision(value: unknown) {
	return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function fileFor(kind: Kind, id: string) {
	switch (kind) {
		case 'character':
			return projectFiles.character(scope, id).path
		case 'location':
			return projectFiles.location(scope, id).path
		case 'relation':
			return projectFiles.relations(scope).path
		case 'timeline':
			return projectFiles.timeline(scope).path
		case 'foreshadowing':
			return projectFiles.foreshadowing(scope).path
		case 'style':
			return projectFiles.style(scope).path
		case 'glossary':
			return projectFiles.glossary(scope).path
	}
}

export type ReferenceSlot = 'full' | 'face'

export function referenceSlotOf(
	description: string,
): ReferenceSlot | undefined {
	if (description.startsWith('全身参考') || description.endsWith('· 全身参考'))
		return 'full'
	if (description.startsWith('脸部参考') || description.endsWith('· 脸部参考'))
		return 'face'
	return undefined
}
