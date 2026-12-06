import { readFile } from 'node:fs/promises'
import {
	TextReader,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipWriter,
} from '@zip.js/zip.js'

/**
 * 视觉设定工作台 e2e 的源书（task 08）：合成的两章 EPUB，第一章两位主要
 * 角色 Ada 与 Bob 都出场（工作台左栏因此有两张第一章角色卡），内嵌两张
 * 插图——duo.png 是双人的人设图（裁切管线把 Ada 与 Bob 各自框出全身与
 * 脸部，多人图拆给各角色），plain.png 没有可识别角色。两张图都是
 * tests/fixtures/source/illustration-crops/ 里程序绘制的纯色块小图，
 * 裁切 verdict 走合成磁带，不依赖真书、第三方作品图或网络资源。
 *
 * 章节标题段必须逐字节存活于提取（预览提示词引用它们，磁带键哈希
 * 提示词），所以正文段落保持纯文本、不加内联实体。
 */
export const workbenchTitle = '雾港双人舞'

export const workbenchChapters = {
	first: {
		title: '第一章 码头',
		paragraphs: [
			'雾起时，港口的灯一盏盏亮了起来。',
			'Ada：「船比预期的早到了。」',
			'Bob：「我去接缆绳，你看着货单。」',
			'Ada：「小心脚下，木板潮了。」',
		],
	},
	second: {
		title: '第二章 仓库',
		paragraphs: [
			'仓库深处，只有一盏吊灯还亮着。',
			'Bob：「货单上的数目对不上。」',
			'Ada：「那就开箱，一箱一箱点。」',
		],
	},
} as const

export async function workbenchEpub(): Promise<Uint8Array> {
	const cropsDir = new URL('./illustration-crops/', import.meta.url)
	const [duo, plain] = await Promise.all(
		['duo.png', 'plain.png'].map((file) => readFile(new URL(file, cropsDir))),
	)
	const first = [
		`<h1 id="one">${workbenchChapters.first.title}</h1>`,
		`<p>${workbenchChapters.first.paragraphs[0]}</p>`,
		'<img src="images/duo.png"/>',
		`<p>${workbenchChapters.first.paragraphs[1]}</p>`,
		`<p>${workbenchChapters.first.paragraphs[2]}</p>`,
		`<p>${workbenchChapters.first.paragraphs[3]}</p>`,
	].join('')
	const second = [
		`<h1 id="two">${workbenchChapters.second.title}</h1>`,
		`<p>${workbenchChapters.second.paragraphs[0]}</p>`,
		`<p>${workbenchChapters.second.paragraphs[1]}</p>`,
		`<p>${workbenchChapters.second.paragraphs[2]}</p>`,
		'<img src="images/plain.png"/>',
	].join('')
	const parts: Record<string, string | Uint8Array> = {
		'META-INF/container.xml':
			'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
		'book.opf': `<package><metadata><dc:title xmlns:dc="http://purl.org/dc/elements/1.1/">${workbenchTitle}</dc:title></metadata><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="img1" href="images/duo.png" media-type="image/png"/><item id="img2" href="images/plain.png" media-type="image/png"/></manifest><spine><itemref idref="body"/></spine></package>`,
		'nav.xhtml': `<html xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol><li><a href="body.xhtml#one">${workbenchChapters.first.title}</a></li><li><a href="body.xhtml#two">${workbenchChapters.second.title}</a></li></ol></nav></body></html>`,
		'body.xhtml': `<html xmlns="http://www.w3.org/1999/xhtml"><body>${first}${second}</body></html>`,
		'images/duo.png': duo,
		'images/plain.png': plain,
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
