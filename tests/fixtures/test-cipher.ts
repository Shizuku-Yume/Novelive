import { createAesGcmCipher } from '../../packages/creator/src/config'

/**
 * Shared TEST-ONLY config cipher key: fixed, publicly visible bytes so tests
 * and cassette author scripts exercise the real AES-256-GCM sealing path
 * without depending on any machine-specific keychain state. Never use this
 * key (or this helper) outside tests — it protects nothing. Exported as raw
 * bytes as well for tests that boot the real creator entry and must hand the
 * same key through the `nl:secrets-init` handshake.
 */
export const testCipherKey = Buffer.alloc(32, 7)

export function createTestCipher() {
	return createAesGcmCipher(testCipherKey)
}
