import { createWriteStream } from 'node:fs'
import { mkdir, rm } from 'node:fs/promises'
import { dirname } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { packageMimetype } from '@novelive/format/package'
import {
	PackageCodecError,
	type WorkPackage,
} from '@novelive/format/package/codec'
import {
	assertExtractionWriteContained,
	PackageExtractionError,
} from './containment'

// Extracts a work package into `destination` with the same contract as the
// codec's own `extractTo` (fresh destination, no `mimetype` marker,
// all-or-nothing), while verifying that every write stays inside the
// destination (F3b). The codec validates entry names lexically, but a
// tampered extraction root could otherwise redirect writes outside the
// destination through symlinks. Containment is checked both before creating
// the parent directories — so `mkdir` itself never writes through a symlink
// — and again immediately before the file write, once the whole parent
// chain exists and fully resolves.
export async function extractPackageContained(
	archive: WorkPackage,
	destination: string,
): Promise<void> {
	let created = false
	try {
		await mkdir(destination, { mode: 0o700 })
		created = true
		for (const entryPath of archive.entries()) {
			if (entryPath === packageMimetype.path) continue
			const output = await assertExtractionWriteContained(
				destination,
				entryPath,
			)
			await mkdir(dirname(output), { recursive: true })
			await assertExtractionWriteContained(destination, entryPath)
			await pipeline(
				await archive.openEntry(entryPath),
				createWriteStream(output, { flags: 'wx' }),
			)
		}
	} catch (cause) {
		if (created) await rm(destination, { recursive: true, force: true })
		if (
			cause instanceof PackageCodecError ||
			cause instanceof PackageExtractionError
		)
			throw cause
		throw new PackageCodecError(
			'write_failed',
			'Could not extract work package',
			{ cause },
		)
	}
}
