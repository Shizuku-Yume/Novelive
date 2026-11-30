import { randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
	type ConfigCipher,
	createAesGcmCipher,
} from '../../../packages/creator/src/config'
import { isFsError } from '../../../packages/creator/src/fs-error'

/**
 * DEVELOPMENT ONLY — never ship this in any packaged build.
 *
 * The desktop app protects config secrets with a random data key wrapped by
 * the OS keychain (Electron safeStorage). The dev bridge has no keychain, so
 * it uses this explicit development cipher instead: a random 32-byte key
 * stored in plaintext inside the dev data directory as `dev-only-secrets.key`
 * (mode 0600, atomic write). The file name and this comment say it plainly:
 * the key is NOT protected — anyone with read access to the dev data
 * directory can open every sealed API key. This exists solely so the
 * browser-based dev harness exercises the same encryption code path as the
 * packaged app.
 */
export async function createDevOnlyCipher(dataDir: string): Promise<{
	cipher: ConfigCipher
	keyPath: string
}> {
	const keyPath = join(dataDir, 'dev-only-secrets.key')
	let existing: Buffer | null
	try {
		existing = await readFile(keyPath)
	} catch (error) {
		// A missing key file is the expected first-run case and falls
		// through to generating a fresh key; every other read error
		// (permissions, corruption at the fs level) propagates.
		if (!isFsError(error, 'ENOENT')) throw error
		existing = null
	}
	if (existing && existing.length === 32) {
		return { cipher: createAesGcmCipher(existing), keyPath }
	}
	const key = randomBytes(32)
	await mkdir(dataDir, { recursive: true })
	const temporary = `${keyPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
	await writeFile(temporary, key, { mode: 0o600 })
	await chmod(temporary, 0o600)
	await rename(temporary, keyPath)
	return { cipher: createAesGcmCipher(key), keyPath }
}
