import { createHash } from 'node:crypto'
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { corruptProgressMarker } from '@novelive/player/contract'
import { expect, test } from 'vitest'
import { FileProgressStore } from '../../../apps/desktop/src/save-data'

test('corrupt progress is not auto-overwritten and is rebuilt only after an exact backup', async () => {
	const root = await mkdtemp(join(tmpdir(), 'continue-progress-'))
	const workId = 'work'
	const directory = join(
		root,
		'player-progress',
		createHash('sha256').update(workId).digest('hex'),
	)
	const file = join(directory, 'progress.json')
	const corrupted = Buffer.from([0x7b, 0xff, 0x0a])
	try {
		await mkdir(directory, { recursive: true })
		const store = new FileProgressStore(root)
		const empty = { mainline: null, read: [], saves: [] }
		const malformed = JSON.stringify({ ...empty, legacySaves: [null] })
		await writeFile(file, malformed)
		await expect(store.load(workId)).rejects.toThrow(corruptProgressMarker)
		await expect(store.save(workId, empty)).rejects.toThrow(
			corruptProgressMarker,
		)
		expect(await readFile(file, 'utf8')).toBe(malformed)
		await writeFile(file, corrupted)
		await expect(store.load(workId)).rejects.toThrow(corruptProgressMarker)
		await expect(store.save(workId, empty)).rejects.toThrow(
			corruptProgressMarker,
		)
		expect(await readFile(file)).toEqual(corrupted)
		if (process.platform !== 'win32' && process.getuid?.() !== 0) {
			await chmod(directory, 0o500)
			try {
				await expect(store.rebuild(workId)).rejects.toMatchObject({
					code: 'EACCES',
				})
				expect(await readFile(file)).toEqual(corrupted)
			} finally {
				await chmod(directory, 0o700)
			}
		}
		await store.rebuild(workId)
		const backup = (await readdir(directory)).find((name) =>
			name.startsWith('progress-corrupt-'),
		)
		expect(backup).toBeDefined()
		expect(await readFile(join(directory, backup ?? 'missing'))).toEqual(
			corrupted,
		)
		await expect(new FileProgressStore(root).load(workId)).resolves.toEqual(
			empty,
		)
		await expect(store.rebuild(workId)).rejects.toThrow(
			'Progress no longer needs rebuilding',
		)
	} finally {
		await rm(root, { recursive: true, force: true })
	}
})
