import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'

const root = fileURLToPath(new URL('../../', import.meta.url))
const outDir = join(root, 'apps/desktop/assets/icons')
const linuxDir = join(outDir, 'linux')

/**
 * Rounded-tile brand app icon SVG derived from Novelive's brand artwork.
 * `inset` controls outer transparent padding (e.g. 4 on 120 for Linux/Windows,
 * 11 on 120 to match macOS Big Sur+ squircle grid).
 */
function appIconSvg(options) {
	const {
		inset,
		radius,
		glyphScale = 1,
		border = true,
		shadow = true,
	} = options
	const size = 120 - inset * 2
	const cx = 60
	const cy = 60
	const transform =
		glyphScale === 1
			? ''
			: ` transform="translate(${cx} ${cy}) scale(${glyphScale}) translate(${-cx} ${-cy})"`
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="1024" height="1024">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fdfcfa"/>
      <stop offset="1" stop-color="#ece8e1"/>
    </linearGradient>
    <linearGradient id="ink" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#35352f"/>
      <stop offset="1" stop-color="#1e1f1c"/>
    </linearGradient>
    <linearGradient id="clay" x1="0" y1="0" x2="0.9" y2="1">
      <stop offset="0" stop-color="#b8604a"/>
      <stop offset="1" stop-color="#8a3f2d"/>
    </linearGradient>
    <linearGradient id="sand" x1="0" y1="0" x2="0.6" y2="1">
      <stop offset="0" stop-color="#f0e7d7"/>
      <stop offset="1" stop-color="#d6c9b2"/>
    </linearGradient>
    <filter id="tile-shadow" x="-15%" y="-15%" width="130%" height="135%">
      <feDropShadow dx="0" dy="2.2" stdDeviation="2.4" flood-color="#181916" flood-opacity="0.22"/>
    </filter>
    <filter id="glyph-drop" x="-25%" y="-25%" width="150%" height="150%">
      <feDropShadow dx="0" dy="2.2" stdDeviation="2.2" flood-color="#181916" flood-opacity="0.16"/>
    </filter>
    <linearGradient id="seam" gradientUnits="userSpaceOnUse" x1="101" y1="61" x2="67" y2="92">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0"/>
      <stop offset="0.18" stop-color="#ffffff" stop-opacity="0.55"/>
      <stop offset="0.82" stop-color="#ffffff" stop-opacity="0.55"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <clipPath id="tile-clip">
      <rect x="${inset}" y="${inset}" width="${size}" height="${size}" rx="${radius}" ry="${radius}"/>
    </clipPath>
    <clipPath id="glyph">
      <path d="M23 42 Q23 30 35 30 L67 30 L67 92 L35 92 Q23 92 23 80 Z"/>
      <path d="M67 30 Q87 34 96 47 Q101 54 101 61 Q101 68 96 75 Q87 88 67 92 Z"/>
    </clipPath>
  </defs>

  <g${shadow ? ' filter="url(#tile-shadow)"' : ''}>
    <rect x="${inset}" y="${inset}" width="${size}" height="${size}" rx="${radius}" ry="${radius}" fill="url(#bg)"/>
  </g>

  <g clip-path="url(#tile-clip)">
    <g${transform}>
      <g filter="url(#glyph-drop)">
        <path d="M23 42 Q23 30 35 30 L67 30 L67 92 L35 92 Q23 92 23 80 Z" fill="url(#ink)"/>
        <path d="M67 30 Q87 34 96 47 Q101 54 101 61 Q91 68 81 74 Q72 80 67 92 Z" fill="url(#clay)"/>
        <path d="M101 61 Q91 68 81 74 Q72 80 67 92 Q87 88 96 75 Q101 68 101 61 Z" fill="url(#sand)"/>
      </g>
      <g clip-path="url(#glyph)">
        <path d="M101 61 Q91 68 81 74 Q72 80 67 92" fill="none" stroke="url(#seam)" stroke-width="1.2" stroke-linecap="round"/>
      </g>
      <g fill="#faf9f7" opacity="0.9">
        <rect x="34" y="45" width="22" height="4" rx="2"/>
        <rect x="34" y="55" width="15" height="4" rx="2"/>
        <rect x="34" y="65" width="20" height="4" rx="2"/>
        <rect x="34" y="75" width="12" height="4" rx="2"/>
      </g>
    </g>
    ${
			border
				? `<rect x="${inset + 0.6}" y="${inset + 0.6}" width="${size - 1.2}" height="${size - 1.2}" rx="${Math.max(0, radius - 0.6)}" ry="${Math.max(0, radius - 0.6)}" fill="none" stroke="#181916" stroke-opacity="0.12" stroke-width="1.2"/>`
				: ''
		}
  </g>
</svg>`
}

/**
 * Monochrome template tray icon for macOS menu bar (black shapes + transparent
 * cutouts so macOS tints it cleanly for both light and dark menu bars).
 */
function macTrayTemplateSvg() {
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="256" height="256">
  <defs>
    <mask id="cutouts">
      <rect width="120" height="120" fill="#ffffff"/>
      <!-- text line cutouts -->
      <rect x="29" y="42" width="25" height="5.5" rx="2.75" fill="#000000"/>
      <rect x="29" y="53.5" width="18" height="5.5" rx="2.75" fill="#000000"/>
      <rect x="29" y="65" width="23" height="5.5" rx="2.75" fill="#000000"/>
      <rect x="29" y="76.5" width="14" height="5.5" rx="2.75" fill="#000000"/>
      <!-- spine & curl seam cutouts -->
      <rect x="65.5" y="24" width="3.5" height="72" fill="#000000"/>
      <path d="M107 60 Q95 68 84 75 Q74 82 68 96" fill="none" stroke="#000000" stroke-width="4.2" stroke-linecap="round"/>
    </mask>
  </defs>
  <g mask="url(#cutouts)">
    <path d="M16 39 Q16 25 30 25 L67 25 L67 95 L30 95 Q16 95 16 81 Z" fill="#000000"/>
    <path d="M67 25 Q90 30 101 45 Q107 52 107 60 Q95 68 84 75 Q74 82 67 95 Z" fill="#000000"/>
    <path d="M107 60 Q95 68 84 75 Q74 82 67 95 Q90 90 101 75 Q107 68 107 60 Z" fill="#000000" fill-opacity="0.45"/>
  </g>
</svg>`
}

async function renderPng(svg, size) {
	return sharp(Buffer.from(svg), { density: 600 })
		.resize(size, size, {
			fit: 'contain',
			background: { r: 0, g: 0, b: 0, alpha: 0 },
		})
		.png({ compressionLevel: 9 })
		.toBuffer()
}

/**
 * Encode PNG buffers as a multi-resolution Windows ICO file (PNG-in-ICO,
 * supported since Windows Vista and by electron-builder / rcedit).
 */
function encodeIco(entries) {
	const count = entries.length
	const headerSize = 6 + count * 16
	const header = Buffer.alloc(headerSize)
	header.writeUInt16LE(0, 0) // reserved
	header.writeUInt16LE(1, 2) // type: icon
	header.writeUInt16LE(count, 4)

	let offset = headerSize
	for (let i = 0; i < count; i += 1) {
		const { size, data } = entries[i]
		const entryOffset = 6 + i * 16
		header.writeUInt8(size >= 256 ? 0 : size, entryOffset)
		header.writeUInt8(size >= 256 ? 0 : size, entryOffset + 1)
		header.writeUInt8(0, entryOffset + 2) // color palette
		header.writeUInt8(0, entryOffset + 3) // reserved
		header.writeUInt16LE(1, entryOffset + 4) // color planes
		header.writeUInt16LE(32, entryOffset + 6) // bits per pixel
		header.writeUInt32LE(data.length, entryOffset + 8)
		header.writeUInt32LE(offset, entryOffset + 12)
		offset += data.length
	}
	return Buffer.concat([header, ...entries.map((entry) => entry.data)])
}

/**
 * Encode PNG buffers into an Apple ICNS container using modern PNG icon types.
 */
function encodeIcns(chunks) {
	const blocks = chunks.map(({ type, data }) => {
		const block = Buffer.alloc(8 + data.length)
		block.write(type, 0, 4, 'ascii')
		block.writeUInt32BE(block.length, 4)
		data.copy(block, 8)
		return block
	})
	const total = 8 + blocks.reduce((sum, block) => sum + block.length, 0)
	const header = Buffer.alloc(8)
	header.write('icns', 0, 4, 'ascii')
	header.writeUInt32BE(total, 4)
	return Buffer.concat([header, ...blocks])
}

async function main() {
	await mkdir(linuxDir, { recursive: true })

	// Linux & Windows rounded squircle tile (compact 4-unit margin on 120 grid)
	const desktopSvg = appIconSvg({ inset: 4, radius: 24, glyphScale: 1.06 })
	const linuxSizes = [16, 24, 32, 48, 64, 128, 256, 512, 1024]
	const desktopPngs = new Map()
	for (const size of linuxSizes) {
		const data = await renderPng(desktopSvg, size)
		desktopPngs.set(size, data)
		await writeFile(join(linuxDir, `${size}x${size}.png`), data)
	}

	// Windows multi-resolution ICO
	const icoSizes = [16, 24, 32, 48, 64, 128, 256]
	const ico = encodeIco(
		icoSizes.map((size) => ({ size, data: desktopPngs.get(size) })),
	)
	await writeFile(join(outDir, 'icon.ico'), ico)

	// macOS Big Sur+ squircle grid (~82% tile area, ~11.5-unit padding on 120 grid)
	const macSvg = appIconSvg({ inset: 11.5, radius: 22, glyphScale: 0.94 })
	const macSizes = [16, 32, 64, 128, 256, 512, 1024]
	const macPngs = new Map()
	for (const size of macSizes) {
		macPngs.set(size, await renderPng(macSvg, size))
	}
	const icns = encodeIcns([
		{ type: 'icp4', data: macPngs.get(16) },
		{ type: 'icp5', data: macPngs.get(32) },
		{ type: 'icp6', data: macPngs.get(64) },
		{ type: 'ic07', data: macPngs.get(128) },
		{ type: 'ic08', data: macPngs.get(256) },
		{ type: 'ic09', data: macPngs.get(512) },
		{ type: 'ic10', data: macPngs.get(1024) },
		{ type: 'ic11', data: macPngs.get(32) }, // 16x16@2x
		{ type: 'ic12', data: macPngs.get(64) }, // 32x32@2x
		{ type: 'ic13', data: macPngs.get(256) }, // 128x128@2x
		{ type: 'ic14', data: macPngs.get(512) }, // 256x256@2x
	])
	await writeFile(join(outDir, 'icon.icns'), icns)

	// Linux & Windows tray icons: slightly tighter margin & bolder glyph for small panels
	const traySvg = appIconSvg({
		inset: 2,
		radius: 26,
		glyphScale: 1.15,
		border: true,
		shadow: false,
	})
	await writeFile(join(outDir, 'tray.png'), await renderPng(traySvg, 22))
	await writeFile(join(outDir, 'tray@2x.png'), await renderPng(traySvg, 44))
	await writeFile(join(outDir, 'tray-win.png'), await renderPng(traySvg, 32))
	await writeFile(join(outDir, 'tray-win@2x.png'), await renderPng(traySvg, 64))

	// macOS menu bar template icons (monochrome black + alpha)
	const templateSvg = macTrayTemplateSvg()
	await writeFile(
		join(outDir, 'trayTemplate.png'),
		await renderPng(templateSvg, 22),
	)
	await writeFile(
		join(outDir, 'trayTemplate@2x.png'),
		await renderPng(templateSvg, 44),
	)

	console.log('Generated Novelive icons in', outDir)
}

await main()
