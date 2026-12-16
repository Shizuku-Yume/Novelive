import type { Config } from '../contract/config-schema'
import { type ConfigCipher, isDecryptError } from './cipher'
import { isLegacySealed, openLegacy } from './legacy-secrets'

export function collectKeys(
	config: Config,
	each: (apiKey: string, set: (next: string) => void) => void,
): Config {
	let changed = false
	const replace = <T extends { apiKey: string }>(model: T): T => {
		const copy = { ...model }
		each(model.apiKey, (sealed) => {
			changed = true
			copy.apiKey = sealed
		})
		return copy
	}
	const next = {
		...config,
		...(config.providers ? { providers: config.providers.map(replace) } : {}),
		models: {
			fast: replace(config.models.fast),
			main: replace(config.models.main),
			writing: replace(config.models.writing),
			visual: replace(config.models.visual),
			image: replace(config.models.image),
		},
	}
	return changed ? next : config
}

export function mapKeys(
	config: Config,
	transform: (key: string) => string,
): Config {
	return collectKeys(config, (apiKey, set) => set(transform(apiKey)))
}

/**
 * One-time migration: every legacy-format (`v1:`, hardcoded-key) ciphertext
 * is decrypted with the retired key and re-sealed with the injected cipher.
 * Empty values stay empty; already-`v2:` values are verified to open with the
 * current key (throwing otherwise, so a wrong data key still surfaces as
 * `decrypt_failed` even when legacy values are present). When `redact` is
 * given, legacy ciphertext the retired key can no longer open (bit rot) is
 * replaced with the redaction string instead of throwing — used for backup
 * files, where wiping the irrecoverable secret beats deleting the creator's
 * only recovery copy of everything else in the file.
 */
export function migrateKeys(
	config: Config,
	cipher: ConfigCipher,
	redact?: string,
): Config {
	return collectKeys(config, (apiKey, set) => {
		if (!apiKey) return
		if (isLegacySealed(apiKey)) {
			try {
				set(cipher.seal(openLegacy(apiKey)))
			} catch (error) {
				// Only decrypt failure of the legacy value (bit rot — the retired
				// key can no longer open it) may be redacted; anything unexpected
				// propagates.
				if (!isDecryptError(error) || redact === undefined) throw error
				set(redact)
			}
			return
		}
		cipher.open(apiKey)
	})
}

/**
 * True when any secret in the file content is still legacy-format ciphertext.
 * Scans every string value rather than just known fields so corrupted or
 * partially-written files are still classified correctly.
 */
export function fileContainsLegacySecrets(content: string): boolean {
	for (const match of content.matchAll(/"((?:[^"\\]|\\.)*)"/g)) {
		let value: unknown
		try {
			value = JSON.parse(`"${match[1]}"`)
		} catch (error) {
			// The scan runs over corrupted files on purpose: regex-valid escape
			// pairs JSON rejects (e.g. `\z` inside a damaged string) are not
			// legacy ciphertext, so that one string is skipped — the scan
			// continues over every other value in the file.
			if (!(error instanceof SyntaxError)) throw error
			continue
		}
		if (typeof value === 'string' && isLegacySealed(value)) return true
	}
	return false
}
