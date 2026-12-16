// 从 short-book.txt 重建 short-book.epub。
// 用法：node tests/fixtures/real-short-book/build-epub.mjs
// 插图用手写 SVG 经 sharp 转 PNG，不下载任何图片。

import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
	TextReader,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipWriter,
} from '@zip.js/zip.js'
import sharp from 'sharp'

const here = dirname(fileURLToPath(import.meta.url))

// 插图与第二章「夜试」的场景对应：暮色里红鲤主鸢升上望风台，
// 山脚下镇子灯火初上，师徒二人立在岭顶。
const illustrationSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800">
  <defs>
    <linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#1c2447"/>
      <stop offset="0.55" stop-color="#4a3560"/>
      <stop offset="0.82" stop-color="#a95c47"/>
      <stop offset="1" stop-color="#e0975a"/>
    </linearGradient>
    <linearGradient id="carp" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#e2452c"/>
      <stop offset="1" stop-color="#a31f14"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="800" fill="url(#sky)"/>
  <circle cx="990" cy="140" r="52" fill="#f4e8c8" opacity="0.9"/>
  <circle cx="975" cy="128" r="12" fill="#e6d6ac" opacity="0.6"/>
  <g opacity="0.85">
    <circle cx="180" cy="110" r="2.5" fill="#fff8e0"/>
    <circle cx="330" cy="70" r="2" fill="#fff8e0"/>
    <circle cx="520" cy="130" r="2.5" fill="#fff8e0"/>
    <circle cx="700" cy="60" r="2" fill="#fff8e0"/>
    <circle cx="90" cy="220" r="2" fill="#fff8e0"/>
    <circle cx="430" cy="200" r="1.8" fill="#fff8e0"/>
    <circle cx="1120" cy="260" r="2.2" fill="#fff8e0"/>
  </g>
  <path d="M0 470 Q180 390 360 445 Q540 500 720 440 Q900 380 1200 460 L1200 800 L0 800 Z" fill="#232a44"/>
  <path d="M0 560 Q260 490 520 545 Q780 600 1200 530 L1200 800 L0 800 Z" fill="#161b30"/>
  <g fill="#0d1122">
    <path d="M120 610 L160 585 L200 610 Z"/>
    <rect x="128" y="610" width="64" height="34"/>
    <path d="M225 622 L260 598 L295 622 Z"/>
    <rect x="232" y="622" width="56" height="28"/>
    <path d="M330 605 L372 578 L414 605 Z"/>
    <rect x="339" y="605" width="66" height="40"/>
    <path d="M450 625 L485 602 L520 625 Z"/>
    <rect x="457" y="625" width="56" height="26"/>
    <path d="M560 608 L600 583 L640 608 Z"/>
    <rect x="568" y="608" width="64" height="36"/>
    <path d="M685 622 L720 600 L755 622 Z"/>
    <rect x="692" y="622" width="56" height="26"/>
  </g>
  <g fill="#ffca6a">
    <rect x="140" y="616" width="9" height="11"/>
    <rect x="168" y="618" width="9" height="11"/>
    <rect x="246" y="628" width="8" height="10"/>
    <rect x="352" y="613" width="9" height="11"/>
    <rect x="382" y="615" width="9" height="11"/>
    <rect x="470" y="630" width="8" height="10"/>
    <rect x="582" y="614" width="9" height="11"/>
    <rect x="610" y="616" width="9" height="11"/>
    <rect x="706" y="628" width="8" height="10"/>
  </g>
  <path d="M0 800 L0 690 Q150 640 320 680 Q470 715 640 685 L640 800 Z" fill="#0a0e1c"/>
  <path d="M474 220 Q400 420 268 652" fill="none" stroke="#d8d2c0" stroke-width="1.6" opacity="0.8"/>
  <g transform="translate(640 270) rotate(20)">
    <path d="M182 -4 Q240 -34 292 -70 Q262 -8 296 58 Q238 36 184 12 Z" fill="#c93b24"/>
    <path d="M-178 6 Q-160 -48 -70 -64 Q30 -82 118 -44 Q168 -22 186 -2 Q170 22 112 42 Q20 72 -78 52 Q-158 34 -178 6 Z" fill="url(#carp)"/>
    <path d="M-70 -64 Q-30 -96 22 -92 Q-8 -66 -22 -58 Z" fill="#c93b24"/>
    <path d="M-60 52 Q-24 88 30 84 Q-6 56 -20 46 Z" fill="#e8b34a" opacity="0.95"/>
    <g fill="none" stroke="#f2c14e" stroke-width="4" opacity="0.8">
      <path d="M-70 -30 q16 -18 32 0 q16 -18 32 0 q16 -18 32 0 q16 -18 32 0"/>
      <path d="M-84 -2 q16 -18 32 0 q16 -18 32 0 q16 -18 32 0 q16 -18 32 0 q16 -18 32 0"/>
      <path d="M-70 26 q16 -18 32 0 q16 -18 32 0 q16 -18 32 0 q16 -18 32 0"/>
    </g>
    <circle cx="-128" cy="-22" r="16" fill="#fdf3d8"/>
    <circle cx="-126" cy="-22" r="8.5" fill="#14101e"/>
    <circle cx="-123" cy="-26" r="2.5" fill="#fdf3d8"/>
    <path d="M-178 6 Q-192 2 -198 -8" fill="none" stroke="#f2c14e" stroke-width="3.5" stroke-linecap="round"/>
    <path d="M-176 12 Q-190 14 -198 22" fill="none" stroke="#f2c14e" stroke-width="3.5" stroke-linecap="round"/>
    <path d="M-170 -32 Q-120 -52 -60 -58" fill="none" stroke="#f2c14e" stroke-width="3" opacity="0.6" stroke-linecap="round"/>
    <path d="M296 -58 Q340 -30 372 6 Q330 22 300 30" fill="none" stroke="#c93b24" stroke-width="7" stroke-linecap="round"/>
    <path d="M300 -24 Q352 -2 386 34" fill="none" stroke="#e8b34a" stroke-width="6" stroke-linecap="round"/>
    <path d="M298 8 Q344 34 368 66" fill="none" stroke="#c93b24" stroke-width="5" stroke-linecap="round"/>
  </g>
  <g fill="#05070f">
    <circle cx="252" cy="634" r="9"/>
    <path d="M244 642 Q252 638 260 642 L264 676 Q252 682 240 676 Z"/>
    <circle cx="292" cy="640" r="11"/>
    <path d="M282 650 Q292 645 302 650 L306 688 Q292 695 278 688 Z"/>
  </g>
  <path d="M256 648 Q268 656 282 654" fill="none" stroke="#05070f" stroke-width="6" stroke-linecap="round"/>
</svg>`

function escapeXml(value) {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
}

function parseBook(txt) {
	const lines = txt
		.replace(/^\ufeff/, '')
		.replace(/\r\n?/g, '\n')
		.split('\n')
	const chapters = []
	for (const line of lines) {
		const trimmed = line.trim()
		if (!trimmed) continue
		const heading = trimmed.match(/^(第[一二三四五六七八九十]+章)\s*(.*)$/)
		if (heading && trimmed.length <= 30 && !/[。！？]/.test(trimmed)) {
			chapters.push({ title: trimmed, paragraphs: [] })
		} else {
			const chapter = chapters.at(-1)
			if (!chapter)
				throw new Error(`正文出现在第一个章节标题之前：${trimmed.slice(0, 20)}`)
			chapter.paragraphs.push(trimmed)
		}
	}
	if (chapters.length !== 3)
		throw new Error(`预期 3 章，实际解析出 ${chapters.length} 章`)
	return chapters
}

function chapterXhtml(chapter, illustration) {
	const blocks = [
		`<h1>${escapeXml(chapter.title)}</h1>`,
		...chapter.paragraphs.map((paragraph, index) => {
			const image =
				illustration && index === illustration.afterParagraph
					? `<div class="illustration"><img src="images/red-carp.png" alt="暮色里，红鲤主鸢从栖风镇上空升起"/></div>`
					: ''
			return `<p>${escapeXml(paragraph)}</p>${image}`
		}),
	]
	return `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml">
<head><title>${escapeXml(chapter.title)}</title></head>
<body>
${blocks.join('\n')}
</body>
</html>
`
}

async function main() {
	const txt = await readFile(join(here, 'short-book.txt'), 'utf8')
	const chapters = parseBook(txt)

	// 插图落在第二章写到红鲤「钻进暮色里」的段落之后，与正文场景对应。
	const anchor = chapters[1].paragraphs.findIndex((paragraph) =>
		paragraph.includes('钻进暮色里'),
	)
	if (anchor < 0) throw new Error('第二章缺少插图锚点段落（「钻进暮色里」）')

	const png = await sharp(Buffer.from(illustrationSvg), { density: 96 })
		.png()
		.toBuffer()

	const navItems = chapters
		.map(
			(chapter, index) =>
				`<li><a href="chapter-${index + 1}.xhtml">${escapeXml(chapter.title)}</a></li>`,
		)
		.join('')
	const manifestChapters = chapters
		.map(
			(_, index) =>
				`<item id="chapter-${index + 1}" href="chapter-${index + 1}.xhtml" media-type="application/xhtml+xml"/>`,
		)
		.join('')
	const spine = chapters
		.map((_, index) => `<itemref idref="chapter-${index + 1}"/>`)
		.join('')

	const entries = [
		['mimetype', 'application/epub+zip', { level: 0 }],
		[
			'META-INF/container.xml',
			`<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>
`,
		],
		[
			'OEBPS/content.opf',
			`<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/" unique-identifier="book-id" version="3.0">
<metadata>
<dc:identifier id="book-id">urn:novelive-fixture:zhi-yuan-du</dc:identifier>
<dc:title>纸鸢渡</dc:title>
<dc:language>zh-CN</dc:language>
<dc:creator>Novelive 测试夹具</dc:creator>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
${manifestChapters}
<item id="red-carp" href="images/red-carp.png" media-type="image/png"/>
</manifest>
<spine>
${spine}
</spine>
</package>
`,
		],
		[
			'OEBPS/nav.xhtml',
			`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<head><title>纸鸢渡 目录</title></head>
<body>
<nav epub:type="toc"><h1>目录</h1><ol>${navItems}</ol></nav>
</body>
</html>
`,
		],
		...chapters.map((chapter, index) => [
			`OEBPS/chapter-${index + 1}.xhtml`,
			chapterXhtml(
				chapter,
				index === 1 ? { afterParagraph: anchor } : undefined,
			),
		]),
	]

	const zip = new ZipWriter(new Uint8ArrayWriter(), {
		extendedTimestamp: false,
		keepOrder: true,
	})
	for (const [name, content, options] of entries) {
		await zip.add(name, new TextReader(content), options)
	}
	await zip.add('OEBPS/images/red-carp.png', new Uint8ArrayReader(png))
	const bytes = await zip.close()
	await writeFile(join(here, 'short-book.epub'), Buffer.from(bytes))
	console.log(
		`已生成 short-book.epub：${chapters.length} 章，插图 ${png.byteLength} 字节`,
	)
}

await main()
