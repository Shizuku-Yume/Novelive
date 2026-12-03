import {
	chmod,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import {
	createAesGcmCipher,
	createConfigStore,
} from '../../packages/creator/src/config'
import {
	isLegacySealed,
	openLegacy,
} from '../../packages/creator/src/config/legacy-secrets'

function testKey(seed: number): Uint8Array {
	const key = new Uint8Array(32)
	key.fill(seed)
	return key
}

const cipher = () => createAesGcmCipher(testKey(7))
const wrongCipher = () => createAesGcmCipher(testKey(8))

let userData: string
let path: string

beforeEach(async () => {
	userData = await mkdtemp(join(tmpdir(), 'novelive-secrets-'))
	path = join(userData, 'config.json')
})

afterEach(async () => {
	await rm(userData, { recursive: true, force: true })
})

describe('AES-GCM config cipher', () => {
	test('seal/open round trips arbitrary plaintext', () => {
		const c = cipher()
		for (const plain of ['', 'sk-test-123', '密钥 with ünïcode 🔑'])
			expect(c.open(c.seal(plain))).toBe(plain)
	})

	test('sealed values carry the v2 prefix and a random nonce', () => {
		const c = cipher()
		const first = c.seal('same-plaintext')
		const second = c.seal('same-plaintext')
		expect(first).toMatch(/^v2:[a-f0-9]{24}:[a-f0-9]{32}:[a-f0-9]+$/)
		expect(first).not.toBe(second)
	})

	test('ciphertext never contains the plaintext key', () => {
		const plain = 'sk-live-abcdef123456'
		expect(cipher().seal(plain)).not.toContain(plain)
	})

	test('open throws with a wrong key', () => {
		const sealed = cipher().seal('sk-secret')
		expect(() => wrongCipher().open(sealed)).toThrow()
	})

	test('open throws on tampered ciphertext and missing prefix', () => {
		const sealed = cipher().seal('sk-secret')
		const parts = sealed.split(':')
		parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith('00') ? '01' : '00')
		expect(() => cipher().open(parts.join(':'))).toThrow()
		expect(() => cipher().open(sealed.slice(3))).toThrow()
		expect(() => cipher().open('plaintext')).toThrow()
	})

	test('rejects keys that are not 32 bytes', () => {
		expect(() => createAesGcmCipher(new Uint8Array(16))).toThrow()
		expect(() => createAesGcmCipher(new Uint8Array(0))).toThrow()
	})
})

describe('legacy secret migration', () => {
	test('legacy helper round trips with the retired key', () => {
		const sealed =
			'v1:1ef8ce7aa8334f3f60b3aaa9:b83c837d124385726b4382639791d803:ac56013d15c4'
		expect(isLegacySealed(sealed)).toBe(true)
		expect(isLegacySealed(cipher().seal('sk-old'))).toBe(false)
		expect(openLegacy(sealed)).toBe('sk-old')
	})

	// Legacy ciphertext fixtures sealed with the retired hardcoded key
	// (AES-256-GCM, `v1:<nonce>:<tag>:<ciphertext>` format), recorded once
	// before the sealing helper was removed from production code.
	const legacyFixtures: Record<string, string> = {
		'sk-legacy-secret':
			'v1:47763f8bf74391db9fdbd14a:d591c222ebc69f3e2b654ae359fe6f96:1bb08886867f6f0e7b00b363ca3532e3',
		'sk-legacy-backup':
			'v1:e79e14ad3630a8499aa5eb15:39d03c032b7f17df797898b6f33b870b:8afb7dc97e93434cac4cfb275cfdef38',
		'sk-legacy-neutralize':
			'v1:b912c705371a0ce4fcb843f1:6dd89f33f90235c84e784e0b6267b034:e395577c228578af82138ba7d6b5aea4f6e2c1d3',
		'sk-legacy-io':
			'v1:7dd6be726f8749a9502345ad:48119a2588d4b07b0baa77be248648d9:7b755cdd175e92b45d95348e',
	}

	async function writeLegacyFile(apiKey: string) {
		const sealed = legacyFixtures[apiKey]
		if (!sealed) throw new Error(`No legacy fixture for ${apiKey}`)
		const initial = await cipher().seal('')
		void initial
		// Build a full valid config object by starting from the defaults the
		// store writes, then swapping the sealed key for the legacy format.
		const probe = await mkdtemp(join(tmpdir(), 'novelive-probe-'))
		try {
			const probeStore = createConfigStore(probe, cipher(), true)
			await probeStore.update({
				models: {
					fast: {
						apiKey,
						model: 'legacy-probe-model',
						baseUrl: 'https://probe.example.test/v1',
						contextWindow: 8192,
					},
				},
			})
			const content = JSON.parse(
				await readFile(join(probe, 'config.json'), 'utf8'),
			)
			content.models.fast.apiKey = sealed
			await writeFile(path, `${JSON.stringify(content, null, 2)}\n`)
			return sealed
		} finally {
			await rm(probe, { recursive: true, force: true })
		}
	}

	test('migrates legacy ciphertext on first load and rewrites the file', async () => {
		const apiKey = 'sk-legacy-secret'
		const legacy = await writeLegacyFile(apiKey)
		expect(await readFile(path, 'utf8')).toContain(legacy)

		const store = createConfigStore(userData, cipher(), true)
		expect(await store.resolveTextModel('fast')).toMatchObject({ apiKey })

		const content = await readFile(path, 'utf8')
		expect(content).not.toContain('v1:')
		expect(content).not.toContain(legacy)
		expect(content).not.toContain(apiKey)
		expect(content).toContain('v2:')

		// A second store with the same key reads the migrated file directly.
		const reopened = createConfigStore(userData, cipher(), true)
		expect(await reopened.resolveTextModel('fast')).toMatchObject({ apiKey })
	})

	test('rewrites legacy backups and redacts undecryptable ciphertext in place', async () => {
		const apiKey = 'sk-legacy-backup'
		const legacy = await writeLegacyFile(apiKey)
		const backupContent = await readFile(path, 'utf8')
		await writeFile(`${path}.bak-1000`, backupContent)
		// A backup whose legacy ciphertext is corrupted beyond recovery: the
		// legacy key cannot open it, so migration must blank the secret in
		// place — no legacy ciphertext may survive, but the file is the
		// creator's only recovery copy of the rest of the config and must not
		// be silently deleted.
		const corrupted = JSON.parse(backupContent)
		const parts = corrupted.models.fast.apiKey.split(':')
		parts[3] = parts[3].slice(0, -2) + (parts[3].endsWith('00') ? '01' : '00')
		const undecryptable = parts.join(':')
		corrupted.models.fast.apiKey = undecryptable
		corrupted.models.main.apiKey =
			'v1:4c62a1c8d5e24db93bb3e357:05a52844425cfd8983c726036cf51da9:594f488640cd8452328e2850ac816845947c790045389fd891b189'
		await writeFile(`${path}.bak-1001`, JSON.stringify(corrupted, null, 2))

		const store = createConfigStore(userData, cipher(), true)
		expect(await store.resolveTextModel('fast')).toMatchObject({ apiKey })

		// The corrupted backup survives: the undecryptable legacy secret is
		// blanked, every other field — including the still-valid legacy secret
		// — is recovered, and no legacy ciphertext remains anywhere.
		const entries = await readdir(userData)
		expect(entries).toContain('config.json.bak-1001')
		const redacted = await readFile(`${path}.bak-1001`, 'utf8')
		expect(redacted).not.toContain('v1:')
		expect(redacted).not.toContain(undecryptable)
		const recovered = JSON.parse(redacted)
		expect(recovered.models.fast.apiKey).toBe('')
		expect(cipher().open(recovered.models.main.apiKey)).toBe(
			'sk-main-in-corrupted-backup',
		)
		expect(recovered.theme).toBe(corrupted.theme)

		const rewritten = await readFile(`${path}.bak-1000`, 'utf8')
		expect(rewritten).not.toContain('v1:')
		expect(rewritten).not.toContain(legacy)
		expect(rewritten).toContain('v2:')
		// The rewritten backup is a valid config readable with the new cipher.
		const parsed = JSON.parse(rewritten)
		expect(cipher().open(parsed.models.fast.apiKey)).toBe(apiKey)
	})

	test('neutralizes unparseable backups holding legacy ciphertext without deleting them', async () => {
		const apiKey = 'sk-legacy-neutralize'
		await writeLegacyFile(apiKey)
		// Genuinely unparseable (not valid JSON) yet visibly carrying legacy
		// ciphertext — migration cannot rewrite it field by field, so it is
		// replaced with a redaction placeholder rather than silently deleted:
		// no legacy ciphertext survives, and the incident leaves a trace.
		const legacy =
			'v1:9ae50f5c69cd3aeb9c98e752:447721f104a38ef9e7f7beafa031f13d:379276fc05cb269d69c0'
		const mangled = `{ "models": { "fast": { "apiKey": "${legacy}" `
		await writeFile(`${path}.bak-5000`, mangled)

		const store = createConfigStore(userData, cipher(), true)
		expect(await store.resolveTextModel('fast')).toMatchObject({ apiKey })

		const entries = await readdir(userData)
		expect(entries).toContain('config.json.bak-5000')
		const neutralized = await readFile(`${path}.bak-5000`, 'utf8')
		expect(neutralized).not.toContain('v1:')
		expect(neutralized).not.toContain(legacy)
		expect(JSON.parse(neutralized)).toMatchObject({
			redacted: expect.stringContaining('redacted'),
		})
	})

	test('leaves backups without legacy ciphertext untouched', async () => {
		const store = createConfigStore(userData, cipher(), true)
		await store.update({
			models: {
				fast: {
					apiKey: 'sk-current',
					model: 'probe-model',
					baseUrl: 'https://probe.example.test/v1',
					contextWindow: 8192,
				},
			},
		})
		const content = await readFile(path, 'utf8')
		await writeFile(`${path}.bak-2000`, content)

		const legacy =
			'v1:1ef8ce7aa8334f3f60b3aaa9:b83c837d124385726b4382639791d803:ac56013d15c4'
		const tampered = JSON.parse(content)
		tampered.models.fast.apiKey = legacy
		await writeFile(path, `${JSON.stringify(tampered, null, 2)}\n`)

		expect(
			await createConfigStore(userData, cipher(), true).resolveTextModel(
				'fast',
			),
		).toMatchObject({ apiKey: 'sk-old' })
		expect(await readFile(`${path}.bak-2000`, 'utf8')).toBe(content)
	})

	test('migrates legacy backups even when config.json is already v2', async () => {
		// Crash-window scenario: config.json was re-sealed but the process died
		// before backups were rewritten — the next load must finish the job.
		const apiKey = 'sk-current'
		const store = createConfigStore(userData, cipher(), true)
		await store.update({
			models: {
				fast: {
					apiKey,
					model: 'probe-model',
					baseUrl: 'https://probe.example.test/v1',
					contextWindow: 8192,
				},
			},
		})
		const content = JSON.parse(await readFile(path, 'utf8'))
		content.models.fast.apiKey =
			'v1:69c0cc5c0474353ba7b41be7:f1dc26b3287c6160a0b54f9120bcad51:accf4946b91e20e9421bbba5caf612a3'
		await writeFile(`${path}.bak-3000`, `${JSON.stringify(content, null, 2)}\n`)

		const reopened = createConfigStore(userData, cipher(), true)
		expect(await reopened.resolveTextModel('fast')).toMatchObject({ apiKey })
		const rewritten = await readFile(`${path}.bak-3000`, 'utf8')
		expect(rewritten).not.toContain('v1:')
		expect(cipher().open(JSON.parse(rewritten).models.fast.apiKey)).toBe(
			'sk-backup-secret',
		)
	})

	test('migrates a backup mixing legacy and already-migrated v2 secrets', async () => {
		// Crash-window shape: the migration of config.json re-sealed some
		// slots but died before finishing — the backup holds v1 and v2 side by
		// side and must still migrate instead of being dropped.
		const store = createConfigStore(userData, cipher(), true)
		await store.update({
			models: {
				fast: {
					apiKey: 'sk-fast',
					model: 'probe-model',
					baseUrl: 'https://probe.example.test/v1',
					contextWindow: 8192,
				},
				image: { apiKey: 'sk-image' },
			},
		})
		const content = JSON.parse(await readFile(path, 'utf8'))
		content.models.fast.apiKey =
			'v1:a5caddc8f757bef4ca4dd0a5:65493c3f00fbc405458dd256ca35f773:f70d71994ba256'
		// image stays v2 with the current key — mixed file
		await writeFile(`${path}.bak-4000`, `${JSON.stringify(content, null, 2)}\n`)
		// force the main config to contain legacy so migration triggers
		const mainContent = JSON.parse(await readFile(path, 'utf8'))
		mainContent.models.fast.apiKey =
			'v1:a5caddc8f757bef4ca4dd0a5:65493c3f00fbc405458dd256ca35f773:f70d71994ba256'
		await writeFile(path, `${JSON.stringify(mainContent, null, 2)}\n`)

		const reopened = createConfigStore(userData, cipher(), true)
		expect(await reopened.resolveTextModel('fast')).toMatchObject({
			apiKey: 'sk-fast',
		})
		const rewritten = JSON.parse(await readFile(`${path}.bak-4000`, 'utf8'))
		expect(rewritten.models.fast.apiKey).toMatch(/^v2:/)
		expect(cipher().open(rewritten.models.fast.apiKey)).toBe('sk-fast')
		expect(cipher().open(rewritten.models.image.apiKey)).toBe('sk-image')
	})

	test('a v2 config sealed with another key surfaces decrypt_failed', async () => {
		const store = createConfigStore(userData, cipher(), true)
		await store.update({
			models: {
				fast: {
					apiKey: 'sk-secret',
					model: 'probe-model',
					baseUrl: 'https://probe.example.test/v1',
					contextWindow: 8192,
				},
			},
		})

		const wrong = createConfigStore(userData, wrongCipher(), true)
		const result = await wrong.get()
		expect(result).toEqual({ configError: { path, reason: 'decrypt_failed' } })
		await expect(wrong.update({ theme: 'dark' })).rejects.toMatchObject({
			code: 'invalid_config',
		})
		// The config file is left intact, not silently dropped.
		expect(await readFile(path, 'utf8')).toContain('v2:')
	})

	test('an IO failure in the migration write-back is not decrypt_failed and leaves the config untouched', async () => {
		// chmod-based read-only directories are the deterministic way to make
		// the migration write-back fail (EACCES on the staging write), but the
		// check is skipped when running as root because CAP_DAC_OVERRIDE lets
		// root write anyway — there is no deterministic unprivileged way to
		// force disk-full or a failing rename in a unit test.
		if (process.getuid?.() === 0) return
		const apiKey = 'sk-legacy-io'
		await writeLegacyFile(apiKey)
		const original = await readFile(path, 'utf8')
		expect(original).toContain('v1:')

		const store = createConfigStore(userData, cipher(), true)
		await chmod(userData, 0o555)
		try {
			// The write-back stages `<path>.tmp-<uuid>` inside the data
			// directory, so a read-only directory fails it with EACCES. The raw
			// IO error must propagate — not the 'please re-enter API key'
			// decrypt_failed classification.
			await expect(store.get()).rejects.toMatchObject({ code: 'EACCES' })
			// The config bytes are untouched and still decryptable.
			expect(await readFile(path, 'utf8')).toBe(original)

			// reset() must not treat the IO failure as a broken config: the
			// readUnlocked failure is raw IO, not proof of a broken file, so
			// no '.bak-' backup of the healthy original is taken. (The write
			// of the reset defaults itself fails inside the same read-only
			// window; what matters here is the classification.)
			await expect(store.reset()).rejects.toMatchObject({ code: 'EACCES' })
		} finally {
			await chmod(userData, 0o700)
		}
		expect(
			(await readdir(userData)).filter((n) => n.includes('.bak-')),
		).toEqual([])
		expect(await readFile(path, 'utf8')).toBe(original)

		// With permissions restored the migration completes normally on the
		// next read: the original key is recovered and the file re-sealed.
		const reopened = createConfigStore(userData, cipher(), true)
		expect(await reopened.resolveTextModel('fast')).toMatchObject({ apiKey })
		expect(await readFile(path, 'utf8')).toContain('v2:')
	})

	test('an unreadable config file is not treated as missing and never overwritten', async () => {
		// Regression guard for the §1 rule that read failures are not
		// "missing": only ENOENT yields the fresh-install defaults. An
		// existing-but-unreadable config must surface `unreadable` and the
		// file must stay byte-for-byte intact — silently entering the
		// defaults path would let a later update overwrite a healthy config.
		if (process.getuid?.() === 0) return
		const store = createConfigStore(userData, cipher(), true)
		await store.update({
			models: {
				fast: {
					apiKey: 'sk-precious',
					model: 'probe-model',
					baseUrl: 'https://probe.example.test/v1',
					contextWindow: 8192,
				},
			},
		})
		const original = await readFile(path, 'utf8')
		await chmod(path, 0o000)
		try {
			expect(await store.get()).toEqual({
				configError: { path, reason: 'unreadable' },
			})
			// Reset refuses to treat a healthy-but-unreadable file as broken:
			// the raw EACCES propagates instead of silently restoring defaults
			// over the creator's real config.
			await expect(store.reset()).rejects.toMatchObject({ code: 'EACCES' })
		} finally {
			await chmod(path, 0o600)
		}
		expect(await readFile(path, 'utf8')).toBe(original)
		expect(
			(await readdir(userData)).filter((n) => n.includes('.bak-')),
		).toEqual([])
		// Readable again: the config is intact and decrypts normally.
		expect(
			await createConfigStore(userData, cipher(), true).resolveTextModel(
				'fast',
			),
		).toMatchObject({ apiKey: 'sk-precious' })
	})
})

describe('config snapshot secret storage state', () => {
	test('reflects keychain availability in the masked config', async () => {
		for (const available of [true, false]) {
			const directory = await mkdtemp(join(tmpdir(), 'novelive-secrets-'))
			try {
				const store = createConfigStore(directory, cipher(), available)
				const result = await store.get()
				if ('configError' in result) throw new Error('unexpected config error')
				expect(result.secretStorage).toEqual({ protected: available })
			} finally {
				await rm(directory, { recursive: true, force: true })
			}
		}
	})
})
