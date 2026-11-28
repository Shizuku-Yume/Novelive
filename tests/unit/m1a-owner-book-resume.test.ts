import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { bindOwnerBookRunModels } from '../acceptance/owner-book-resume'

test('W4 reuses a directory only when its saved selection has matching model provenance', async () => {
	const dir = await mkdtemp(join(tmpdir(), 'novelive-w4-models-'))
	const path = join(dir, 'models.json')
	const models = {
		synthesisModel: 'gemini-3.8-flash',
		selectionModel: 'devin-swe-2-1',
	}
	try {
		await expect(bindOwnerBookRunModels(path, models, true)).rejects.toThrow(
			'Use a new W4 run directory',
		)
		await bindOwnerBookRunModels(path, models, false)
		await bindOwnerBookRunModels(path, models, true)
		await expect(
			bindOwnerBookRunModels(
				path,
				{ ...models, selectionModel: models.synthesisModel },
				true,
			),
		).rejects.toThrow('Use a new W4 run directory')
		expect(JSON.parse(await readFile(path, 'utf8'))).toEqual(models)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
})
