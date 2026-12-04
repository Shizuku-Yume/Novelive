import { readFile } from 'node:fs/promises'
import {
	TextReader,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipWriter,
} from '@zip.js/zip.js'

/**
 * The gate-journey source book (task 06): a synthetic two-chapter EPUB with
 * XHTML named entities (`&nbsp;` — the exact shape that once failed import)
 * and two inline illustrations, one a character design and one decorative.
 * Everything is generated in memory; nothing is a real book or a network
 * resource. The text deliberately keeps the m1b-gate story beats (paper
 * boat, lamplight, Ada) so the production cassette recorded through the
 * maintainer's real path can reuse the existing m1b art responses verbatim.
 *
 * Chapter-marker paragraphs must survive extraction *verbatim*: the preview
 * prompts quote them and cassette keys hash the prompts. That rules out
 * inline `&nbsp;` runs inside prose paragraphs — extraction collapses
 * whitespace — so entities live on their own dedicated paragraphs, exactly
 * like real EPUBs ship blank-line separators.
 */
export const journeyTitle = '纸船与灯火'

export const journeyChapters = {
	first: {
		title: '第一章 纸船',
		paragraphs: [
			'暮色中，一只纸船从桥下漂过。',
			'Ada：「纸船快漂远了。」',
			'Ada：「我们顺着岸边走吧。」',
		],
	},
	second: {
		title: '第二章 灯火',
		paragraphs: ['桥边的灯亮了，纸船继续向前漂。', 'Ada：「灯火亮起来了。」'],
	},
} as const

export async function journeyEpub(): Promise<Uint8Array> {
	const [character, irrelevant] = await Promise.all(
		['character.png', 'irrelevant.png'].map((file) =>
			readFile(new URL(`./epub/synthetic/${file}`, import.meta.url)),
		),
	)
	const entity = '<p>&nbsp;&nbsp;&nbsp;</p>'
	const first = [
		`<h1 id="one">${journeyChapters.first.title}</h1>`,
		`<p>${journeyChapters.first.paragraphs[0]}</p>`,
		entity,
		'<img src="images/character.png"/>',
		`<p>${journeyChapters.first.paragraphs[1]}</p>`,
		`<p>${journeyChapters.first.paragraphs[2]}</p>`,
	].join('')
	const second = [
		`<h1 id="two">${journeyChapters.second.title}</h1>`,
		`<p>${journeyChapters.second.paragraphs[0]}</p>`,
		`<p>${journeyChapters.second.paragraphs[1]}</p>`,
		entity,
		'<img src="images/irrelevant.png"/>',
	].join('')
	const parts: Record<string, string | Uint8Array> = {
		'META-INF/container.xml':
			'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
		'book.opf':
			'<package><metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">纸船与灯火</dc:title></metadata><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="img1" href="images/character.png" media-type="image/png"/><item id="img2" href="images/irrelevant.png" media-type="image/png"/></manifest><spine><itemref idref="body"/></spine></package>',
		'nav.xhtml': `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="body.xhtml#one">${journeyChapters.first.title}</a></li><li><a href="body.xhtml#two">${journeyChapters.second.title}</a></li></ol></nav></body></html>`,
		'body.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body>${first}${second}</body></html>`,
		'images/character.png': character,
		'images/irrelevant.png': irrelevant,
	}
	const zip = new ZipWriter(new Uint8ArrayWriter())
	for (const [name, data] of Object.entries(parts))
		await zip.add(
			name,
			typeof data === 'string'
				? new TextReader(data)
				: new Uint8ArrayReader(data),
		)
	return zip.close()
}
