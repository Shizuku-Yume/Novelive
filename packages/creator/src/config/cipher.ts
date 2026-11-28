import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'

/**
 * Seal/open interface the config store encrypts API keys with. Implementations
 * are injected by the host: the desktop main process hands the utility process
 * a random data key protected by the OS keychain, the dev bridge and tests
 * provide their own explicit keys. There is deliberately no default key in
 * this package.
 */
export interface ConfigCipher {
	seal(plain: string): string
	open(sealed: string): string
}

const prefix = 'v2:'
const envelopePattern = /^v2:[a-f0-9]{24}:[a-f0-9]{32}:(?:[a-f0-9]{2})*$/

/**
 * AES-256-GCM envelope cipher over a random 32-byte data key. Sealed values
 * carry a `v2:` format prefix, a random 12-byte nonce and the auth tag, all
 * hex-encoded: `v2:<nonce>:<tag>:<ciphertext>`. `open` throws on malformed
 * input, a missing prefix, a wrong key or tampered ciphertext — callers map
 * that to the `decrypt_failed` config error path.
 */
export function createAesGcmCipher(key: Uint8Array): ConfigCipher {
	if (key.length !== 32)
		throw new Error('Config cipher key must be exactly 32 bytes')
	return {
		seal(plain: string): string {
			const nonce = randomBytes(12)
			const cipher = createCipheriv('aes-256-gcm', key, nonce)
			const ciphertext = Buffer.concat([
				cipher.update(plain, 'utf8'),
				cipher.final(),
			])
			return `${prefix}${nonce.toString('hex')}:${cipher.getAuthTag().toString('hex')}:${ciphertext.toString('hex')}`
		},
		open(sealed: string): string {
			if (!envelopePattern.test(sealed))
				throw new Error('Invalid encrypted secret')
			const [, nonce, tag, ciphertext] = sealed.split(':')
			const decipher = createDecipheriv(
				'aes-256-gcm',
				key,
				Buffer.from(nonce, 'hex'),
			)
			decipher.setAuthTag(Buffer.from(tag, 'hex'))
			return Buffer.concat([
				decipher.update(Buffer.from(ciphertext, 'hex')),
				decipher.final(),
			]).toString('utf8')
		},
	}
}
