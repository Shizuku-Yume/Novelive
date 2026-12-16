const base64Chunk = 32 * 1024

/** 分块编码，避免逐字节字符串拼接的平方级内存占用。 */
export function base64Encode(bytes: Uint8Array): string {
	let binary = ''
	for (let offset = 0; offset < bytes.length; offset += base64Chunk)
		binary += String.fromCharCode(
			...bytes.subarray(offset, offset + base64Chunk),
		)
	return btoa(binary)
}
