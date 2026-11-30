import { createDecipheriv } from 'node:crypto'
import { decryptErrorCode, isDecryptError } from './cipher'

/**
 * One-time migration support for the legacy config secret format. This is the
 * ONLY module in the codebase that knows the old hardcoded key: versions
 * before the safeStorage envelope change sealed API keys with AES-256-GCM
 * under a key compiled into the binary, formatted as
 * `v1:<nonce hex>:<tag hex>:<ciphertext hex>`. On first load the config store
 * decrypts every legacy value it finds (in config.json and in backup files)
 * with this key and re-seals it with the injected cipher, so no legacy
 * ciphertext remains afterwards. Never use this key for new ciphertext.
 */
const legacyKey = Buffer.from(
	'df846708a87a482a44b97ed9fd8391e212d2995862fa4447fdbd9b9001ab99058',
	'hex',
)

const legacyPattern = /^v1:[a-f0-9]{24}:[a-f0-9]{32}:(?:[a-f0-9]{2})+$/

/** True when the value is a legacy-format sealed secret. */
export function isLegacySealed(sealed: string): boolean {
	return legacyPattern.test(sealed)
}

/**
 * Decrypts a legacy-format sealed secret with the retired hardcoded key.
 * Throws when the value is not legacy format or the ciphertext does not
 * verify.
 */
export function openLegacy(sealed: string): string {
	const fail = (message: string): never => {
		throw Object.assign(new Error(message), { code: decryptErrorCode })
	}
	try {
		if (!legacyPattern.test(sealed)) fail('Not a legacy secret')
		const [, nonce, tag, ciphertext] = sealed.split(':')
		const decipher = createDecipheriv(
			'aes-256-gcm',
			legacyKey,
			Buffer.from(nonce, 'hex'),
		)
		decipher.setAuthTag(Buffer.from(tag, 'hex'))
		return Buffer.concat([
			decipher.update(Buffer.from(ciphertext, 'hex')),
			decipher.final(),
		]).toString('utf8')
	} catch (error) {
		if (isDecryptError(error)) throw error
		// Same stamping contract as the v2 cipher: every failure of the open
		// primitive itself is a decrypt failure by construction.
		throw Object.assign(new Error('Legacy secret does not verify'), {
			code: decryptErrorCode,
			cause: error,
		})
	}
}
