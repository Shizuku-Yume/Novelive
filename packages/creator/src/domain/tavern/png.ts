import { crc32 } from 'node:zlib'

/** 在 PNG 结尾前写入 tEXt 块，值按角色卡规范用 base64。 */
export function withTextChunks(
	png: Buffer,
	texts: Readonly<Record<string, unknown>>,
) {
	const chunks = Object.entries(texts).map(([keyword, value]) => {
		const body = Buffer.concat([
			Buffer.from(`tEXt${keyword}\0`, 'latin1'),
			Buffer.from(
				Buffer.from(JSON.stringify(value), 'utf8').toString('base64'),
				'latin1',
			),
		])
		const size = Buffer.alloc(4)
		size.writeUInt32BE(body.length - 4)
		const sum = Buffer.alloc(4)
		sum.writeUInt32BE(crc32(body))
		return Buffer.concat([size, body, sum])
	})
	const end = png.length - 12
	return Buffer.concat([png.subarray(0, end), ...chunks, png.subarray(end)])
}
