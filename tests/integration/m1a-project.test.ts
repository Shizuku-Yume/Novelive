import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
	importFixture,
	runGate,
	strictFetch,
} from '../fixtures/cassettes/m1a-offline/gate'
import { tempdir } from '../fixtures/tempdir'

test.each([
	{ scenario: 'with chapters in each volume', emptyVolume: false },
	{ scenario: 'with an empty middle volume', emptyVolume: true },
])(
	'imports, prepares and reopens a multivolume TXT project $scenario',
	async ({ emptyVolume }) => {
		const directory = await tempdir('novelive-m1a-offline-')
		try {
			const root = join(directory, 'project')
			await importFixture(root, emptyVolume)
			expect(await runGate(root, strictFetch(), emptyVolume)).toBe(11)
			expect(await runGate(root, strictFetch(), emptyVolume)).toBe(0)
		} finally {
			await rm(directory, { recursive: true, force: true })
		}
	},
)
