import { randomBytes } from 'node:crypto'
import { chmod, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { isFsError } from './fs-error'

/**
 * Subset of Electron's `safeStorage` surface used here, so the store can be
 * unit-tested without a running Electron instance. Electron 45 ships the
 * asynchronous API (`isAsyncEncryptionAvailable`/`encryptStringAsync`/
 * `decryptStringAsync`); the synchronous methods are deprecated upstream and
 * removed in Electron 46. The async API operates on the same OS keychain and
 * can decrypt data written by the deprecated `encryptString`, and on Linux it
 * still works through a fallback provider when no secret service exists —
 * `getSelectedStorageBackend()` keeps reporting `basic_text` there, which is
 * what `keychainAvailable` inspects.
 */
export interface SecretsStorage {
	isAsyncEncryptionAvailable(): Promise<boolean>
	encryptStringAsync(plainText: string): Promise<Buffer>
	decryptStringAsync(
		encrypted: Buffer,
	): Promise<{ shouldReEncrypt: boolean; result: string }>
	/** Linux only: which password manager backend OSCrypt selected. */
	getSelectedStorageBackend?(): string
}

export interface DataKey {
	key: Buffer
	/**
	 * True when the OS keychain actually protects the wrapped key
	 * (macOS Keychain, Windows DPAPI, or a real Linux secret store). False on
	 * Linux `basic_text`/`unknown` — encryption then uses a hardcoded
	 * plaintext password, so `secrets.key` is obfuscated, not protected.
	 */
	keychainAvailable: boolean
}

async function writeAtomic(path: string, data: Buffer) {
	const temporary = `${path}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
	await writeFile(temporary, data, { mode: 0o600 })
	await chmod(temporary, 0o600)
	await rename(temporary, path)
}

/**
 * True when the platform keychain protects the wrapped data key. On Linux
 * `basic_text` means no secret store was found and the encryption key is a
 * hardcoded plaintext password; `unknown` means the backend could not be
 * determined. Neither counts as protection, though `encryptStringAsync`
 * still works in both cases and we keep using it (obfuscation, not
 * protection).
 */
export async function keychainAvailable(
	storage: Pick<
		SecretsStorage,
		'isAsyncEncryptionAvailable' | 'getSelectedStorageBackend'
	>,
	platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
	if (!(await storage.isAsyncEncryptionAvailable())) return false
	if (platform !== 'linux') return true
	const backend = storage.getSelectedStorageBackend?.() ?? 'unknown'
	return backend !== 'basic_text' && backend !== 'unknown'
}

/**
 * Load or create the 32-byte data key for this user data directory. The key
 * itself is generated once at random and stored wrapped: base64 of the raw
 * key passed through `safeStorage.encryptStringAsync`, the resulting binary
 * blob written to `secrets.key` (atomic tmp+rename, mode 0600).
 *
 * Must only be called after the Electron app is ready: before that
 * `safeStorage` cannot encrypt/decrypt and `getSelectedStorageBackend()`
 * reports `unknown`.
 *
 * When `decryptStringAsync` reports `shouldReEncrypt` (the OS keychain
 * rotated keys or upgraded to a provider with a different security level —
 * `decryptStringAsync` transparently decrypts blobs written by the
 * deprecated synchronous `encryptString`), the same data key is re-wrapped
 * under the current key and atomically rewritten. A failure of that
 * re-wrap (a transient keychain or disk error) is not fatal: the decrypted
 * key is returned anyway and the old blob stays on disk — it still
 * decrypts, so the rewrite is simply retried on the next launch.
 *
 * If the file is missing (`ENOENT`), corrupt, or cannot be decrypted (e.g.
 * the OS keychain was reset or the app signature changed), a fresh key is
 * generated and the file overwritten. The previously encrypted config values
 * then fail to open in the creator process, surfacing the intended
 * `decrypt_failed` UX instead of crashing or silently losing configuration.
 * Every other read error (`EACCES`, I/O errors, ...) propagates: treating a
 * file that exists but cannot be read as missing would overwrite the blob
 * with a fresh key and permanently orphan every `v2:` ciphertext.
 */
export async function loadDataKey(
	userData: string,
	storage: SecretsStorage,
): Promise<DataKey> {
	const path = join(userData, 'secrets.key')
	const available = await keychainAvailable(storage)
	const sealed = await readFile(path).catch((error: unknown) => {
		if (isFsError(error, 'ENOENT')) return null
		throw error
	})
	if (sealed && sealed.length > 0) {
		let decrypted: { shouldReEncrypt: boolean; result: string } | undefined
		try {
			decrypted = await storage.decryptStringAsync(sealed)
		} catch (error) {
			// Keychain reset or corrupt file: fall through and regenerate below.
			// The decryption failure is the ONLY signal that justifies a fresh
			// key — regenerating when the old blob still decrypts would orphan
			// every `v2:` ciphertext it protects.
			console.error(
				'Novelive data key no longer decrypts; generating a fresh key',
				error,
			)
		}
		if (decrypted) {
			const decoded = Buffer.from(decrypted.result, 'base64')
			if (decoded.length === 32) {
				if (decrypted.shouldReEncrypt) {
					try {
						const wrapped = await storage.encryptStringAsync(decrypted.result)
						await writeAtomic(path, wrapped)
					} catch (error) {
						// Re-wrapping is best-effort cleanup: the usable data key is
						// returned below on the main path, the blob on disk still
						// decrypts, and the rewrite is simply retried on the next
						// launch. Falling through to key regeneration here would
						// orphan every existing `v2:` ciphertext.
						console.error(
							'Novelive data key re-wrap failed; retrying on next launch',
							error,
						)
					}
				}
				return { key: decoded, keychainAvailable: available }
			}
		}
	}
	const key = randomBytes(32)
	// The async API keeps encrypting when no real secret store exists: on
	// Linux `basic_text` a fallback provider encrypts with a hardcoded
	// plaintext password (obfuscation only — never silently plaintext). If it
	// ever does throw, the launch is broken beyond repair anyway and the
	// error propagates instead of writing an unprotected key.
	const wrapped = await storage.encryptStringAsync(key.toString('base64'))
	await writeAtomic(path, wrapped)
	return { key, keychainAvailable: available }
}
