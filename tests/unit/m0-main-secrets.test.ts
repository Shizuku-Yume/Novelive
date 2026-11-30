import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import {
	chmod,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
	keychainAvailable,
	loadDataKey,
	type SecretsStorage,
} from '../../apps/desktop/src/main/secrets'

/**
 * Test double for Electron's safeStorage: wraps values with AES-256-GCM
 * under an in-memory "keychain" key. Resetting the keychain key simulates
 * the OS keychain being reset — previously wrapped blobs no longer open.
 */
function fakeStorage(options?: {
	available?: boolean
	backend?: string
	failing?: boolean
}) {
	const keychain = { key: randomBytes(32) }
	const storage: SecretsStorage & { resetKeychain(): void } = {
		isAsyncEncryptionAvailable: async () => options?.available !== false,
		getSelectedStorageBackend: () => options?.backend ?? 'gnome_libsecret',
		resetKeychain: () => {
			keychain.key = randomBytes(32)
		},
		async encryptStringAsync(plainText: string) {
			if (options?.failing)
				throw new Error(
					'Error while encrypting the text provided to safeStorage',
				)
			if (options?.available === false)
				throw new Error('Encryption is not available')
			const iv = randomBytes(12)
			const cipher = createCipheriv('aes-256-gcm', keychain.key, iv)
			const body = Buffer.concat([
				cipher.update(plainText, 'utf8'),
				cipher.final(),
			])
			return Buffer.concat([iv, cipher.getAuthTag(), body])
		},
		async decryptStringAsync(encrypted: Buffer) {
			if (options?.available === false)
				throw new Error('Encryption is not available')
			const iv = encrypted.subarray(0, 12)
			const tag = encrypted.subarray(12, 28)
			const body = encrypted.subarray(28)
			const decipher = createDecipheriv('aes-256-gcm', keychain.key, iv)
			decipher.setAuthTag(tag)
			const result = Buffer.concat([
				decipher.update(body),
				decipher.final(),
			]).toString('utf8')
			return { shouldReEncrypt: false, result }
		},
	}
	return storage
}

/**
 * Variant of the fake whose keychain has rotated to a new key: old blobs
 * still decrypt transparently, but `shouldReEncrypt` is true until the
 * value has been re-encrypted under the current key.
 * `failNextEncrypt` makes the NEXT encryptStringAsync call throw once,
 * simulating a transient keychain error during the re-wrap.
 */
function rotatingStorage() {
	const current = randomBytes(32)
	const previous = randomBytes(32)
	let encryptKey = previous
	let failEncrypt = false
	const storage: SecretsStorage & {
		rotate(): void
		failNextEncrypt(): void
	} = {
		isAsyncEncryptionAvailable: async () => true,
		getSelectedStorageBackend: () => 'gnome_libsecret',
		rotate: () => {
			encryptKey = current
		},
		failNextEncrypt: () => {
			failEncrypt = true
		},
		async encryptStringAsync(plainText: string) {
			if (failEncrypt) {
				failEncrypt = false
				throw new Error(
					'Error while encrypting the text provided to safeStorage',
				)
			}
			const iv = randomBytes(12)
			const cipher = createCipheriv('aes-256-gcm', encryptKey, iv)
			const body = Buffer.concat([
				cipher.update(plainText, 'utf8'),
				cipher.final(),
			])
			return Buffer.concat([iv, cipher.getAuthTag(), body])
		},
		async decryptStringAsync(encrypted: Buffer) {
			const iv = encrypted.subarray(0, 12)
			const tag = encrypted.subarray(12, 28)
			const body = encrypted.subarray(28)
			// The keychain tries the current key first, then legacy keys.
			for (const key of [current, previous]) {
				try {
					const decipher = createDecipheriv('aes-256-gcm', key, iv)
					decipher.setAuthTag(tag)
					const result = Buffer.concat([
						decipher.update(body),
						decipher.final(),
					]).toString('utf8')
					return { shouldReEncrypt: !key.equals(current), result }
				} catch {
					// Not this key: try the next one.
				}
			}
			throw new Error('Error while decrypting the ciphertext')
		},
	}
	return storage
}

let userData: string

beforeEach(async () => {
	userData = await mkdtemp(join(tmpdir(), 'novelive-secrets-'))
})

afterEach(async () => {
	await rm(userData, { recursive: true, force: true })
})

describe('main process data key', () => {
	async function decryptOnDisk(storage: SecretsStorage, path: string) {
		const { result } = await storage.decryptStringAsync(await readFile(path))
		return Buffer.from(result, 'base64')
	}

	test('generates a random 32-byte key on first launch and stores it wrapped', async () => {
		const storage = fakeStorage()
		const first = await loadDataKey(userData, storage)
		expect(first.key.length).toBe(32)
		const path = join(userData, 'secrets.key')
		const onDisk = await readFile(path)
		// The raw key never hits disk: neither binary nor base64 form.
		expect(onDisk.includes(first.key)).toBe(false)
		expect(onDisk.includes(Buffer.from(first.key.toString('base64')))).toBe(
			false,
		)
		expect(onDisk.includes(Buffer.from(first.key.toString('hex')))).toBe(false)
		// But the wrapped blob decrypts back to exactly that key.
		expect(await decryptOnDisk(storage, path)).toEqual(first.key)
		// Written with owner-only permissions.
		expect((await stat(path)).mode & 0o777).toBe(0o600)
	})

	test('two launches generate different keys', async () => {
		const other = await mkdtemp(join(tmpdir(), 'novelive-secrets-'))
		try {
			const storage = fakeStorage()
			const a = await loadDataKey(userData, storage)
			const b = await loadDataKey(other, storage)
			expect(a.key.equals(b.key)).toBe(false)
		} finally {
			await rm(other, { recursive: true, force: true })
		}
	})

	test('reload on later launches returns the same key', async () => {
		const storage = fakeStorage()
		const first = await loadDataKey(userData, storage)
		const second = await loadDataKey(userData, storage)
		expect(second.key).toEqual(first.key)
	})

	test('regenerates when the keychain was reset and the blob no longer decrypts', async () => {
		const storage = fakeStorage()
		const first = await loadDataKey(userData, storage)
		storage.resetKeychain()
		const second = await loadDataKey(userData, storage)
		expect(second.key.length).toBe(32)
		expect(second.key.equals(first.key)).toBe(false)
		// The file is overwritten with a blob wrapped under the new keychain.
		expect(await decryptOnDisk(storage, join(userData, 'secrets.key'))).toEqual(
			second.key,
		)
		// And the regenerated key survives the next launch.
		const third = await loadDataKey(userData, storage)
		expect(third.key).toEqual(second.key)
	})

	test('generates a fresh key when the key file is missing (ENOENT)', async () => {
		const storage = fakeStorage()
		// No secrets.key exists in a fresh userData directory: generation is
		// the expected first-launch path, not an error.
		const key = await loadDataKey(userData, storage)
		expect(key.key.length).toBe(32)
		const reload = await loadDataKey(userData, storage)
		expect(reload.key).toEqual(key.key)
	})

	test('propagates an unreadable key file (EACCES) without overwriting it', async () => {
		const storage = fakeStorage()
		const first = await loadDataKey(userData, storage)
		const path = join(userData, 'secrets.key')
		const before = await readFile(path)
		await chmod(path, 0o000)
		try {
			// The read error must surface instead of being mistaken for a
			// missing key: regenerating here would orphan every v2 ciphertext.
			await expect(loadDataKey(userData, storage)).rejects.toMatchObject({
				code: 'EACCES',
			})
			await chmod(path, 0o600)
			// The original wrapped blob is untouched on disk.
			expect(await readFile(path)).toEqual(before)
			// And once readable again the original key still loads.
			const reloaded = await loadDataKey(userData, storage)
			expect(reloaded.key).toEqual(first.key)
		} finally {
			await chmod(path, 0o600).catch(() => {})
		}
	})

	test('regenerates when the file is corrupt or empty', async () => {
		const storage = fakeStorage()
		const first = await loadDataKey(userData, storage)
		await writeFile(join(userData, 'secrets.key'), Buffer.from([1, 2, 3]))
		const second = await loadDataKey(userData, storage)
		expect(second.key.equals(first.key)).toBe(false)
		// An empty file is corrupt too: it regenerates instead of throwing.
		await writeFile(join(userData, 'secrets.key'), '')
		const third = await loadDataKey(userData, storage)
		expect(third.key.length).toBe(32)
		expect(third.key.equals(second.key)).toBe(false)
		// And the regenerated key is stable across the next launch.
		const fourth = await loadDataKey(userData, storage)
		expect(fourth.key).toEqual(third.key)
	})

	test('works without a keychain (linux basic_text): key persisted, keychainAvailable false', async () => {
		const storage = fakeStorage({ backend: 'basic_text' })
		expect(await keychainAvailable(storage, 'linux')).toBe(false)
		const first = await loadDataKey(userData, storage)
		expect(first.keychainAvailable).toBe(false)
		expect(first.key.length).toBe(32)
		// Still wrapped on disk (obfuscation), never plaintext.
		const onDisk = await readFile(join(userData, 'secrets.key'))
		expect(onDisk.includes(first.key)).toBe(false)
		expect(onDisk.includes(Buffer.from(first.key.toString('base64')))).toBe(
			false,
		)
		const second = await loadDataKey(userData, storage)
		expect(second.key).toEqual(first.key)
	})

	test('keychainAvailable is true for real backends on linux and on mac/windows', async () => {
		for (const backend of [
			'gnome_libsecret',
			'kwallet',
			'kwallet5',
			'kwallet6',
		]) {
			expect(await keychainAvailable(fakeStorage({ backend }), 'linux')).toBe(
				true,
			)
		}
		for (const backend of ['basic_text', 'unknown']) {
			expect(await keychainAvailable(fakeStorage({ backend }), 'linux')).toBe(
				false,
			)
		}
		expect(await keychainAvailable(fakeStorage(), 'darwin')).toBe(true)
		expect(await keychainAvailable(fakeStorage(), 'win32')).toBe(true)
		expect(
			await keychainAvailable(fakeStorage({ available: false }), 'darwin'),
		).toBe(false)
		expect(
			await keychainAvailable(fakeStorage({ available: false }), 'linux'),
		).toBe(false)
	})

	test('does not write a plaintext key when encryption is unavailable', async () => {
		// The async API keeps encrypting via a fallback provider when no real
		// secret store exists — but if a platform ever makes it throw, we
		// propagate rather than persisting the raw key.
		const storage = fakeStorage({ available: false })
		await expect(loadDataKey(userData, storage)).rejects.toThrow()
		await expect(stat(join(userData, 'secrets.key'))).rejects.toMatchObject({
			code: 'ENOENT',
		})
	})

	test('atomic write leaves no temporary files behind', async () => {
		const storage = fakeStorage()
		await loadDataKey(userData, storage)
		expect(await readdir(userData)).toEqual(['secrets.key'])
	})

	test('re-wraps and rewrites the same key when shouldReEncrypt is true', async () => {
		const storage = rotatingStorage()
		const first = await loadDataKey(userData, storage)
		// The keychain rotates to a new key; the blob on disk was wrapped under
		// the legacy key, so the next decrypt reports shouldReEncrypt.
		storage.rotate()
		const before = await readFile(join(userData, 'secrets.key'))
		const second = await loadDataKey(userData, storage)
		// The data key itself is unchanged — only its wrapping is refreshed.
		expect(second.key).toEqual(first.key)
		const after = await readFile(join(userData, 'secrets.key'))
		expect(after.equals(before)).toBe(false)
		// The rewritten blob is now wrapped under the current key: decrypting
		// it no longer asks for a re-encrypt and it still yields the same key.
		const { result, shouldReEncrypt } = await storage.decryptStringAsync(after)
		expect(shouldReEncrypt).toBe(false)
		expect(Buffer.from(result, 'base64')).toEqual(first.key)
		// Owner-only permissions survive the rewrite, and no temp files leak.
		expect((await stat(join(userData, 'secrets.key'))).mode & 0o777).toBe(0o600)
		expect(await readdir(userData)).toEqual(['secrets.key'])
		// And the next launch is stable: same key, no rewrite needed.
		const third = await loadDataKey(userData, storage)
		expect(third.key).toEqual(first.key)
	})

	test('file mode stays owner-only after regeneration', async () => {
		const storage = fakeStorage()
		await loadDataKey(userData, storage)
		// Simulate a pre-existing loose-permission file being replaced.
		await chmod(join(userData, 'secrets.key'), 0o644)
		storage.resetKeychain()
		await loadDataKey(userData, storage)
		expect((await stat(join(userData, 'secrets.key'))).mode & 0o777).toBe(0o600)
	})

	test('a failing re-wrap keeps the decrypted key and the original blob', async () => {
		const storage = rotatingStorage()
		const first = await loadDataKey(userData, storage)
		// Rotate the keychain, then make the one re-wrap encrypt call fail
		// (transient keychain error): decryption itself still succeeds, so the
		// data key must be returned unchanged instead of regenerating — a
		// fresh key here would orphan every v2 ciphertext the old key protects.
		storage.rotate()
		const before = await readFile(join(userData, 'secrets.key'))
		storage.failNextEncrypt()
		const second = await loadDataKey(userData, storage)
		expect(second.key).toEqual(first.key)
		// The on-disk blob is untouched: it still decrypts under the legacy
		// keychain key, so nothing is lost and the rewrite is retried later.
		expect(await readFile(join(userData, 'secrets.key'))).toEqual(before)
		// The next launch — keychain healthy again — performs the re-wrap.
		const third = await loadDataKey(userData, storage)
		expect(third.key).toEqual(first.key)
		const after = await readFile(join(userData, 'secrets.key'))
		expect(after.equals(before)).toBe(false)
		const { result, shouldReEncrypt } = await storage.decryptStringAsync(after)
		expect(shouldReEncrypt).toBe(false)
		expect(Buffer.from(result, 'base64')).toEqual(first.key)
	})
})
