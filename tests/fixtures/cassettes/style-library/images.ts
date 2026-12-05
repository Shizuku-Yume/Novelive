import sharp from 'sharp'

/**
 * Synthetic reference/sample image bytes for the style-library cassette.
 * Nothing here is a real picture: every image is a few colored rectangles
 * rendered by sharp, distinct per key so replay request hashes (which cover
 * the uploaded bytes) differ per reference. `mono` variants are grayscale,
 * so a vision-model-free pipeline step keyed on bytes can tell them apart.
 */
export async function referencePng(
	key: string,
	options: { mono?: boolean } = {},
): Promise<Buffer> {
	let hue = 0
	for (const character of key) hue = (hue * 31 + character.charCodeAt(0)) % 360
	const width = 64
	const height = 96
	const color = (offset: number, saturation: number, lightness: number) =>
		options.mono
			? `hsl(0, 0%, ${lightness}%)`
			: `hsl(${(hue + offset) % 360}, ${saturation}%, ${lightness}%)`
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
	<rect width="${width}" height="${height}" fill="${color(0, 30, 88)}"/>
	<rect x="8" y="8" width="${width - 16}" height="${height - 40}" fill="${color(40, 70, 60)}"/>
	<rect x="16" y="${height - 32}" width="${width - 32}" height="20" fill="${color(190, 60, 40)}"/>
	<circle cx="${width / 2}" cy="24" r="12" fill="${color(120, 55, 70)}"/>
	</svg>`
	return sharp(Buffer.from(svg)).png().toBuffer()
}

/** Lossless-webp sample/trial output bytes, like the pipeline writes. */
export async function sampleWebp(key: string): Promise<Buffer> {
	let hue = 0
	for (const character of key) hue = (hue * 17 + character.charCodeAt(0)) % 360
	const width = 48
	const height = 72
	const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
	<rect width="${width}" height="${height}" fill="hsl(${hue}, 45%, 82%)"/>
	<rect x="6" y="6" width="${width - 12}" height="${height - 12}" fill="hsl(${(hue + 60) % 360}, 65%, 50%)"/>
	</svg>`
	return sharp(Buffer.from(svg)).webp({ lossless: true }).toBuffer()
}
