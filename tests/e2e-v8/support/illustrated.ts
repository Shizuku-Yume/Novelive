import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
	TextReader,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipWriter,
} from '@zip.js/zip.js'
import sharp from 'sharp'
import { picture } from './pictures'
export async function illustrated(root: string) {
	const out = join(root, '雾港夜色.epub')
	const names = [
		'old-lighthouse',
		'key-art',
		'harbor-pier',
		'tide-bookshop',
		'awu-standing',
		'shenmo-standing',
	]
	const zip = new ZipWriter(new Uint8ArrayWriter())
	await zip.add(
		'META-INF/container.xml',
		new TextReader(
			'<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>',
		),
	)
	const chapters = [
		'旧校舍走廊',
		'雨中的提灯',
		'潮声',
		'回家的路',
		'海湾书店',
		'黎明',
	]
	const body = chapters
		.map(
			(title, i) =>
				'<h1>第' +
				'一二三四五六'[i] +
				'章 ' +
				title +
				'</h1><p>爱丽丝提着灯，踏进旧校舍走廊。她在门边发现了一把钥匙。</p><img src="' +
				names[i] +
				'.png"/><p>她听到窗外的雨落在石阶上，从走廊尽头传来猫的叫声。</p><p>远处的灯影映在窗上，这是她第一次来到雾港。</p>',
		)
		.join('')
	await zip.add(
		'body.xhtml',
		new TextReader(
			'<html xmlns="http://www.w3.org/1999/xhtml"><body>' +
				body +
				'</body></html>',
		),
	)
	await zip.add(
		'book.opf',
		new TextReader(
			'<package><metadata/><manifest><item id="body" href="body.xhtml" media-type="application/xhtml+xml"/>' +
				names
					.map(
						(n) =>
							'<item id="' +
							n +
							'" href="' +
							n +
							'.png" media-type="image/png"/>',
					)
					.join('') +
				'</manifest><spine><itemref idref="body"/></spine></package>',
		),
	)
	for (const name of names)
		await zip.add(
			name + '.png',
			new Uint8ArrayReader(
				await sharp(await picture(name))
					.resize(640)
					.png()
					.toBuffer(),
			),
		)
	await writeFile(out, await zip.close())
	return out
}
