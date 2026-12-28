import sharp from 'sharp'

interface Size {
	width: number
	height: number
}

/** The provider only offers fixed aspect ratios. Use the same integer edges in both directions. */
function inside(patch: Size, canvas: Size) {
	const scale = Math.min(
		canvas.width / patch.width,
		canvas.height / patch.height,
	)
	const width = Math.max(1, Math.round(patch.width * scale))
	const height = Math.max(1, Math.round(patch.height * scale))
	return {
		width,
		height,
		left: Math.floor((canvas.width - width) / 2),
		top: Math.floor((canvas.height - height) / 2),
	}
}

export function padLocalEdit(bytes: Buffer, patch: Size, canvas: Size) {
	const { width, height, left, top } = inside(patch, canvas)
	return sharp(bytes)
		.resize(width, height, { fit: 'fill' })
		.extend({
			left,
			top,
			right: canvas.width - width - left,
			bottom: canvas.height - height - top,
			background: '#808080',
		})
		.png()
		.toBuffer()
}

export function extractLocalEdit(bytes: Buffer, patch: Size, canvas: Size) {
	// A downloaded checkpoint need not come from the currently configured model.
	return sharp(bytes)
		.extract(inside(patch, canvas))
		.resize(patch.width, patch.height, { fit: 'fill' })
		.webp({ lossless: true })
		.toBuffer()
}
