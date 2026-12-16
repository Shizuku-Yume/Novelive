import { describe, expect, it } from 'vitest'
import { base64Encode } from '../../packages/ui/src/format/base64'

describe('base64Encode', () => {
	it('encodes large binary buffers in chunks without stack overflow', () => {
		const bytes = new Uint8Array(2 * 1024 * 1024 + 7).fill(255)
		const encoded = base64Encode(bytes)
		expect(encoded.length % 4).toBe(0)
		expect(encoded.startsWith('////')).toBe(true)
		expect(encoded).toBe(Buffer.from(bytes).toString('base64'))
	})
})
