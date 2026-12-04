import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { compile } from '@earendil-works/pi-schema'
import {
	TextReader,
	Uint8ArrayReader,
	Uint8ArrayWriter,
	ZipWriter,
} from '@zip.js/zip.js'
import { afterEach, expect, test, vi } from 'vitest'
import { AgentRunError } from '../../packages/creator/src/agent'
import { extractedBookSchema } from '../../packages/creator/src/contract/import'
import { extractEpub } from '../../packages/creator/src/import/epub'
import {
	classifyIllustrations,
	decodeScreeningImages,
} from '../../packages/creator/src/import/epub/illustrations'
import {
	importFileProject,
	reviseTxtProject,
	screenImportedIllustrations,
} from '../../packages/creator/src/import/wizard'
import type { TextConnection } from '../../packages/creator/src/models/text'
import { Project } from '../../packages/creator/src/project'
import { createReplayFetch } from '../../packages/creator/src/replay'
import {
	projectSpend,
	type RunBudget,
} from '../../packages/creator/src/usage/spend'
import {
	classificationCases,
	classificationExtraction,
	syntheticDirectory,
	visualConnection,
} from '../fixtures/source/epub/classification'
import {
	providerDirectory,
	providerReplay,
	providerUsage,
	runProviderCases,
} from '../fixtures/source/epub/provider'

type ScreeningVerdict = {
	label: 'character' | 'scene' | 'irrelevant'
	reason: string
	characterId?: string
}

// The screening pipeline speaks openai-completions SSE with a finish-tool
// call; fabricating it locally exercises the real kernel, journal, and wire
// parsing without any network or cassette.
function screeningSSE(verdict: ScreeningVerdict) {
	const toolDelta = {
		choices: [
			{
				index: 0,
				delta: {
					role: 'assistant',
					tool_calls: [
						{
							index: 0,
							id: 'call_1',
							type: 'function',
							function: {
								name: 'submit_screening',
								arguments: JSON.stringify(verdict),
							},
						},
					],
				},
				finish_reason: null,
			},
		],
	}
	const finishDelta = {
		choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
		usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
	}
	return `data: ${JSON.stringify(toolDelta)}\n\ndata: ${JSON.stringify(finishDelta)}\n\ndata: [DONE]\n\n`
}

// A fetch that answers every vision request with the given verdict (or the
// per-request verdict picker) while capturing request bodies for prompt
// assertions. Paired with record-mode replay into a throwaway directory so
// the replay layer is exercised exactly as in production.
function screeningFetch(
	pick: (body: string) => ScreeningVerdict,
	captured: string[],
): typeof globalThis.fetch {
	return async (_input, init) => {
		const body = typeof init?.body === 'string' ? init.body : ''
		captured.push(body)
		return new Response(screeningSSE(pick(body)), {
			headers: { 'content-type': 'text/event-stream' },
		})
	}
}

// Concatenated user-message text parts of a captured chat-completions body:
// where the chapter, nearby text, and archive-path context lines live.
function requestUserText(capturedBody: string): string {
	const request = JSON.parse(capturedBody)
	return request.messages
		.filter((message: { role: string }) => message.role === 'user')
		.flatMap((message: { content: unknown }) =>
			Array.isArray(message.content)
				? message.content
						.filter(
							(part: { type?: string }) => part.type === 'text' || !part.type,
						)
						.map((part: { text?: string }) => part.text ?? '')
				: [typeof message.content === 'string' ? message.content : ''],
		)
		.join('\n')
}

// System-prompt text of a captured body: where the bible and character roster
// are pinned as the stable cache prefix.
function requestSystemText(capturedBody: string): string {
	const request = JSON.parse(capturedBody)
	return request.messages
		.filter(
			(message: { role: string }) =>
				message.role === 'system' || message.role === 'developer',
		)
		.map((message: { content: unknown }) =>
			typeof message.content === 'string'
				? message.content
				: JSON.stringify(message.content),
		)
		.join('\n')
}

const screeningDirectories: string[] = []
afterEach(async () => {
	for (const directory of screeningDirectories.splice(0))
		await rm(directory, { recursive: true, force: true })
})

async function screeningOptions(
	pick: (body: string) => ScreeningVerdict,
	captured: string[],
) {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-screening-'))
	screeningDirectories.push(directory)
	return {
		replay: {
			mode: 'record' as const,
			directory,
			fetch: screeningFetch(pick, captured),
		},
		concurrency: 1,
	}
}

const connection: TextConnection = {
	baseUrl: 'https://epub.invalid/v1',
	apiKey: 'offline',
	model: 'gemini-3.8-flash',
	format: 'openai-completions',
	compat: 'auto',
	vision: true,
	contextWindow: 128_000,
}

const caps = (tokens: number, images: number): RunBudget => ({
	tokens,
	images,
})
const image =
	'<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2" fill="red"/></svg>'
const xhtml = (body: string) =>
	`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Hidden</title></head><body>${body}</body></html>`
const nav = xhtml(
	'<nav epub:type="toc"><ol><li><span>Volume A</span><ol><li><a href="chapter.xhtml#one">Nav One</a></li><li><a href="chapter.xhtml#two">Nav Two</a></li></ol></li></ol></nav>',
)
const ncx =
	'<ncx><navMap><navPoint><navLabel><text>NCX One</text></navLabel><content src="chapter.xhtml#one"/></navPoint><navPoint><navLabel><text>NCX Two</text></navLabel><content src="chapter.xhtml#two"/></navPoint></navMap></ncx>'
const body =
	'<h1 id="one">Chapter One</h1><p>First &amp; bright.<a epub:type="noteref">1</a></p><p><img src="images/picture.svg"/></p><aside epub:type="footnote"><p>Not body</p></aside><h2 id="two">Chapter Two</h2><p>Second paragraph.</p>'

type Entry = string | Uint8Array | undefined
async function epub(overrides: Record<string, Entry> = {}) {
	const files: Record<string, Entry> = {
		mimetype: 'application/epub+zip',
		'META-INF/container.xml':
			'<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
		'OPS/book.opf':
			'<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Synthetic Book</dc:title><dc:language>en</dc:language></metadata><manifest><item id="body" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="image" href="images/picture.svg" media-type="image/svg+xml"/></manifest><spine toc="ncx"><itemref idref="body"/></spine></package>',
		'OPS/chapter.xhtml': xhtml(body),
		'OPS/nav.xhtml': nav,
		'OPS/toc.ncx': ncx,
		'OPS/images/picture.svg': image,
		...overrides,
	}
	const zip = new ZipWriter(new Uint8ArrayWriter())
	for (const [path, source] of Object.entries(files))
		if (source !== undefined)
			await zip.add(
				path,
				typeof source === 'string'
					? new TextReader(source)
					: new Uint8ArrayReader(source),
			)
	return zip.close()
}

test.skipIf(!process.env.NL_EPUB_PROVIDER_MODE)(
	'EPUB classification provider driver',
	async () => {
		const mode = process.env.NL_EPUB_PROVIDER_MODE
		if (mode !== 'record' && mode !== 'strict' && mode !== 'synthetic')
			throw new Error('Invalid provider mode')
		await runProviderCases(mode)
	},
	180_000,
)

test
	.skipIf(process.env.NL_EPUB_PROVIDER_MODE !== undefined)
	.each(classificationCases)(
	'strict synthetic visual replay: $label',
	async (sample) => {
		const fetch = vi.fn(() => {
			throw new Error('Network must not run')
		})
		const images = await decodeScreeningImages(classificationExtraction(sample))
		const { candidates, failures } = await classifyIllustrations(
			images,
			sample.bible,
			visualConnection,
			{ replay: { mode: 'strict', directory: syntheticDirectory, fetch } },
		)
		expect(failures).toEqual([])
		expect(candidates[0]).toMatchObject({
			label: sample.label,
			selected: false,
		})
		expect(fetch).not.toHaveBeenCalled()
	},
)

test('treats an empty provider cassette directory as unset', () => {
	expect(providerDirectory('')).toBe(providerDirectory(undefined))
	expect(providerDirectory('/explicit/private')).toBe('/explicit/private')
})

test('keeps usage reservation when provider token counts are incomplete', () => {
	expect(providerUsage({})).toBeUndefined()
	expect(providerUsage({ prompt_tokens: 10 })).toBeUndefined()
	expect(providerUsage({ completion_tokens: 5 })).toBeUndefined()
	expect(providerUsage({ prompt_tokens: 10, completion_tokens: 5 })).toEqual({
		inputTokens: 10,
		outputTokens: 5,
		total: 15,
	})
	expect(
		providerUsage({ prompt_tokens: -1, completion_tokens: 5 }),
	).toBeUndefined()
})

test('reuses an existing provider request without paying or appending duplicate responses', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-epub-record-'))
	const fetch = vi.fn(
		async () =>
			new Response('first response', {
				headers: { 'content-type': 'text/plain' },
			}),
	)
	try {
		for (let index = 0; index < 2; index++) {
			const replay = createReplayFetch(
				providerReplay(directory, fetch, 'offline-regression'),
			)
			expect(
				await (
					await replay('https://relay.invalid/v1/chat/completions', {
						method: 'POST',
						body: '{"fixture":true}',
					})
				).text(),
			).toBe('first response')
		}
		expect(fetch).toHaveBeenCalledTimes(1)
		expect(
			(await readFile(join(directory, 'cassette.jsonl'), 'utf8'))
				.trim()
				.split('\n'),
		).toHaveLength(1)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

test('keeps chapter blocks inside article wrappers', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/chapter.xhtml': xhtml(
				'<article><h1 id="one">Chapter One</h1><p>Alpha.</p><p>Beta.</p></article>',
			),
		}),
	)
	expect(book.volumes[0].chapters[0].paragraphs).toEqual([
		'Chapter One',
		'Alpha.',
		'Beta.',
	])
})

test('does not persist HTTP failures that would poison later recording attempts', async () => {
	const directory = await mkdtemp(join(tmpdir(), 'novelive-epub-http-'))
	const fetch = vi
		.fn()
		.mockResolvedValueOnce(new Response('temporary failure', { status: 500 }))
		.mockResolvedValueOnce(new Response('recovered'))
	const request = () =>
		createReplayFetch(providerReplay(directory, fetch, 'offline-http'))(
			'https://relay.invalid/v1/chat/completions',
		)
	try {
		await expect(request()).rejects.toThrow('Provider HTTP 500')
		expect(await (await request()).text()).toBe('recovered')
		expect(await (await request()).text()).toBe('recovered')
		expect(fetch).toHaveBeenCalledTimes(2)
		expect(
			(await readFile(join(directory, 'cassette.jsonl'), 'utf8'))
				.trim()
				.split('\n'),
		).toHaveLength(1)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

test('keeps TOC chapter breaks at inline anchors', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/chapter.xhtml': xhtml(
				'<h1 id="one">Chapter One</h1><p>First.</p><p><span id="two"/>Second.</p>',
			),
		}),
	)
	expect(book.volumes[0].chapters.map((chapter) => chapter.title)).toEqual([
		'Nav One',
		'Nav Two',
	])
	expect(book.volumes[0].chapters[1].paragraphs).toEqual(['Second.'])
})

test('preserves direct prose around nested block paragraphs', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/chapter.xhtml': xhtml(
				'<blockquote>Before <em>nested</em>.<p>Inside.</p>After.</blockquote>',
			),
		}),
	)
	expect(book.volumes[0].chapters[0].paragraphs).toEqual([
		'Before nested.',
		'Inside.',
		'After.',
	])
})

test('normalizes source wrapping without inventing paragraph or chapter breaks', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/nav.xhtml': undefined,
			'OPS/toc.ncx': undefined,
			'OPS/chapter.xhtml': xhtml(
				'<h1>Chapter\nOne</h1><p>A wrapped\nsentence.<br/>An explicit break.</p>',
			),
		}),
	)
	expect(book.volumes[0].chapters).toHaveLength(1)
	expect(book.volumes[0].chapters[0].paragraphs).toEqual([
		'Chapter One',
		'A wrapped sentence.',
		'An explicit break.',
	])
})

test('keeps footnotes outside prose in chapter notes', async () => {
	const { book } = await extractEpub(await epub())
	expect(book.volumes[0].chapters[0].notes).toEqual(['Not body'])
	expect(book.volumes[0].chapters[0].paragraphs).not.toContain('Not body')
})

test('keeps image-only TOC pages next to the preceding chapter', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/chapter.xhtml': xhtml(
				'<h1 id="one">Chapter One</h1><p>First.</p><h1 id="two">Chapter Two</h1><p>Second.</p><div id="plate"><img src="images/picture.svg"/></div>',
			),
			'OPS/nav.xhtml': nav.replace(
				'</ol></li></ol>',
				'<li><a href="chapter.xhtml#plate">Plate</a></li></ol></li></ol>',
			),
		}),
	)
	expect(book.illustrations[0]).toMatchObject({ chapter: 1 })
	expect(book.volumes[0].chapters).toHaveLength(2)
})

test('does not send invented chapter context for unplaced images', async () => {
	const extraction = await extractEpub(
		await epub({ 'OPS/chapter.xhtml': xhtml('<p>Opening text.</p>') }),
	)
	const captured: string[] = []
	const options = await screeningOptions(
		() => ({ label: 'irrelevant', reason: 'Decoration' }),
		captured,
	)
	const images = await decodeScreeningImages(extraction)
	const { candidates, failures } = await classifyIllustrations(
		images,
		'Bible',
		connection,
		options,
	)
	expect(failures).toEqual([])
	expect(candidates[0].label).toBe('irrelevant')
	expect(captured).toHaveLength(1)
	const userText = requestUserText(captured[0])
	expect(userText).not.toContain('Opening text.')
	expect(userText).toContain('not anchored inside a chapter')
})

test('does not promote subsection or non-chapter headings', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/nav.xhtml': undefined,
			'OPS/toc.ncx': undefined,
			'OPS/chapter.xhtml': xhtml(
				'<h2>Reading notes</h2><p>One.</p><h4>Chapter detail</h4><p>Two.</p>',
			),
		}),
	)
	expect(book.navigation).toBe('spine')
	expect(book.volumes[0].chapters).toHaveLength(1)
})

test('heading fallback does not merge a spine document with an unmatched title', async () => {
	const opf =
		'<package><manifest><item id="one" href="chapter.xhtml"/><item id="two" href="second.xhtml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>'
	const { book } = await extractEpub(
		await epub({
			'OPS/book.opf': opf,
			'OPS/chapter.xhtml': xhtml('<h1>Chapter One</h1><p>First.</p>'),
			'OPS/second.xhtml': xhtml('<h1>The Crossing</h1><p>Second.</p>'),
		}),
	)
	expect(book.navigation).toBe('heading')
	expect(book.volumes[0].chapters.map((chapter) => chapter.title)).toEqual([
		'Chapter One',
		'The Crossing',
	])
	expect(book.volumes[0].chapters[1].paragraphs).toEqual([
		'The Crossing',
		'Second.',
	])
})

test('retains notes before the first TOC chapter', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/chapter.xhtml': xhtml(
				`<section epub:type="copyright-page"><p>Synthetic copyright note.</p></section>${body}`,
			),
		}),
	)
	expect(book.volumes[0].chapters[0].notes).toEqual([
		'Synthetic copyright note.',
		'Not body',
	])
	expect(book.volumes[0].chapters[0].paragraphs).not.toContain(
		'Synthetic copyright note.',
	)
})

test('excludes cover and notes-only files from heading coverage', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/book.opf':
				'<package><manifest><item id="cover" href="cover.xhtml"/><item id="notes" href="notes.xhtml"/><item id="body" href="chapter.xhtml"/><item id="image" href="images/picture.svg" media-type="image/svg+xml"/></manifest><spine><itemref idref="cover"/><itemref idref="notes"/><itemref idref="body"/></spine></package>',
			'OPS/cover.xhtml': xhtml('<img src="images/picture.svg"/>'),
			'OPS/notes.xhtml': xhtml(
				'<section epub:type="copyright-page"><p>Copyright note.</p></section>',
			),
		}),
	)
	expect(book.navigation).toBe('heading')
	expect(book.volumes[0].chapters).toHaveLength(2)
	expect(book.volumes[0].chapters[0].notes).toContain('Copyright note.')
})

test.each([false, true])(
	'preserves the first prose preface with cover=%s',
	async (cover) => {
		const { book } = await extractEpub(
			await epub({
				'OPS/book.opf': `<package><manifest><item id="cover" href="cover.xhtml"/><item id="body" href="chapter.xhtml"/><item id="image" href="images/picture.svg" media-type="image/svg+xml"/></manifest><spine>${cover ? '<itemref idref="cover"/>' : ''}<itemref idref="body"/></spine></package>`,
				'OPS/cover.xhtml': xhtml('<img src="images/picture.svg"/>'),
				'OPS/chapter.xhtml': xhtml(
					'<p>Preface.</p><h1>Chapter One</h1><p>First.</p>',
				),
			}),
		)
		expect(book.navigation).toBe('heading')
		expect(
			book.volumes[0].chapters.map((chapter) => chapter.paragraphs),
		).toEqual([['Preface.'], ['Chapter One', 'First.']])
	},
)

test.each([false, true])(
	'keeps chapter-opening art with its chapter with cover=%s',
	async (cover) => {
		const extraction = await extractEpub(
			await epub({
				'OPS/book.opf': `<package><manifest><item id="cover" href="cover.xhtml"/><item id="body" href="chapter.xhtml"/><item id="image" href="images/picture.svg" media-type="image/svg+xml"/>${cover ? '<item id="cover-image" href="images/cover.svg" media-type="image/svg+xml"/>' : ''}</manifest><spine>${cover ? '<itemref idref="cover"/>' : ''}<itemref idref="body"/></spine></package>`,
				'OPS/cover.xhtml': xhtml('<img src="images/cover.svg"/>'),
				'OPS/images/cover.svg': cover ? image : undefined,
				'OPS/chapter.xhtml': xhtml(
					'<img src="images/picture.svg"/><h1>Chapter One</h1><p>First.</p>',
				),
			}),
		)
		expect(extraction.book.volumes).toHaveLength(1)
		expect(extraction.book.volumes[0].chapters).toHaveLength(1)
		expect(extraction.book.illustrations).toHaveLength(cover ? 2 : 1)
		if (cover)
			expect(extraction.book.illustrations[0]).toEqual({
				archivePath: 'OPS/images/cover.svg',
				volume: 0,
				chapter: 0,
			})
		expect(extraction.book.illustrations.at(-1)).toEqual({
			archivePath: 'OPS/images/picture.svg',
			volume: 0,
			chapter: 0,
			paragraph: 0,
		})
		const captured: string[] = []
		const options = await screeningOptions(
			() => ({ label: 'scene', reason: 'Match' }),
			captured,
		)
		const images = await decodeScreeningImages(extraction)
		const { failures } = await classifyIllustrations(
			images,
			'Bible',
			connection,
			options,
		)
		expect(failures).toEqual([])
		expect(captured).toHaveLength(cover ? 2 : 1)
		const userTexts = captured.map(requestUserText)
		if (cover) {
			expect(userTexts[0]).toContain('not anchored inside a chapter')
			expect(userTexts[0]).not.toContain('Chapter One')
			expect(userTexts[0]).not.toContain('First.')
		}
		const text = userTexts.at(-1) as string
		expect(text).toContain('Chapter: Chapter One')
		expect(text).toContain('First.')
	},
)

test('keeps a later spine file epigraph with that file chapter', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/book.opf':
				'<package><manifest><item id="one" href="chapter.xhtml"/><item id="two" href="second.xhtml"/></manifest><spine><itemref idref="one"/><itemref idref="two"/></spine></package>',
			'OPS/chapter.xhtml': xhtml('<h1>Chapter One</h1><p>First.</p>'),
			'OPS/second.xhtml': xhtml(
				'<p>Second epigraph.</p><h1>Chapter Two</h1><p>Second.</p>',
			),
		}),
	)
	expect(book.volumes[0].chapters[0].paragraphs).toEqual([
		'Chapter One',
		'First.',
	])
	expect(book.volumes[0].chapters[1].paragraphs).toEqual([
		'Second epigraph.',
		'Chapter Two',
		'Second.',
	])
})

test('nav wins over NCX and headings, preserves nested volume and same-file anchors', async () => {
	const result = await extractEpub(await epub())
	expect(compile(extractedBookSchema).validate(result.book).ok).toBe(true)
	expect(result.book).toMatchObject({
		format: 'epub',
		navigation: 'nav',
		metadata: { title: 'Synthetic Book', language: 'en' },
	})
	expect(result.book.volumes[0].title).toBe('Volume A')
	expect(
		result.book.volumes[0].chapters.map((chapter) => chapter.title),
	).toEqual(['Nav One', 'Nav Two'])
	expect(result.book.volumes[0].chapters[0].paragraphs).toEqual([
		'Chapter One',
		'First & bright.',
	])
	expect(result.book.illustrations).toEqual([
		{
			archivePath: 'OPS/images/picture.svg',
			volume: 0,
			chapter: 0,
			paragraph: 1,
		},
	])
	expect(result.images.get('OPS/images/picture.svg')).toEqual(
		new TextEncoder().encode(image),
	)
	expect(await extractEpub(await epub())).toEqual(result)
})

test.each([
	['missing nav', undefined],
	['malformed nav', '<broken>'],
	['empty nav', xhtml('<nav epub:type="toc"/>')],
	[
		'unusable nav',
		xhtml('<nav epub:type="toc"><a href="missing.xhtml">Missing</a></nav>'),
	],
])('falls back to NCX for %s', async (_, source) => {
	const { book } = await extractEpub(await epub({ 'OPS/nav.xhtml': source }))
	expect(book.navigation).toBe('ncx')
	expect(book.volumes[0].chapters.map((chapter) => chapter.title)).toEqual([
		'NCX One',
		'NCX Two',
	])
})

test('falls back to headings then spine without losing paragraph boundaries', async () => {
	const overrides = { 'OPS/nav.xhtml': undefined, 'OPS/toc.ncx': undefined }
	const heading = await extractEpub(await epub(overrides))
	expect(heading.book.navigation).toBe('heading')
	expect(heading.book.volumes[0].chapters).toHaveLength(2)
	const spine = await extractEpub(
		await epub({
			...overrides,
			'OPS/chapter.xhtml': xhtml('<p>Alpha</p><p>Beta</p>'),
		}),
	)
	expect(spine.book.navigation).toBe('spine')
	expect(spine.book.volumes[0].chapters[0].paragraphs).toEqual([
		'Alpha',
		'Beta',
	])
	expect(spine.book.illustrations).toEqual([
		{ archivePath: 'OPS/images/picture.svg', volume: 0, chapter: 0 },
	])
})

test('preserves preface and splits nested NCX volume leaves', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/nav.xhtml': undefined,
			'OPS/chapter.xhtml': xhtml(`<p>Preface text</p>${body}`),
			'OPS/toc.ncx': `<ncx><navMap><navPoint><navLabel><text>NCX Volume</text></navLabel><content src="chapter.xhtml"/>${ncx.replace('<ncx><navMap>', '').replace('</navMap></ncx>', '')}</navPoint></navMap></ncx>`,
		}),
	)
	expect(book.volumes.map((volume) => volume.title)).toEqual([
		'正文',
		'NCX Volume',
	])
	expect(book.volumes[0].chapters[0].paragraphs).toEqual(['Preface text'])
	expect(book.illustrations[0]).toMatchObject({
		volume: 1,
		chapter: 0,
		paragraph: 1,
	})
})

test('accepts standard XHTML doctypes', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/nav.xhtml': undefined,
			'OPS/toc.ncx': undefined,
			'OPS/chapter.xhtml': `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">${xhtml('<h1>Chapter One</h1>')}`,
		}),
	)
	expect(book.navigation).toBe('heading')
	expect(book.volumes[0].chapters[0].title).toBe('Chapter One')
})

test('resolves HTML named entities declared by the external XHTML DTD', async () => {
	const { book } = await extractEpub(
		await epub({
			'OPS/chapter.xhtml': `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">${xhtml('<p>Wait&hellip;&nbsp;what&mdash;&amp;</p>')}`,
		}),
	)
	expect(book.volumes[0].chapters[0].paragraphs).toContain('Wait… what—&')
})

test('spine order, not manifest or navigation order, determines text order across documents', async () => {
	const original = await epub()
	const { ZipReader, Uint8ArrayReader, TextWriter } = await import(
		'@zip.js/zip.js'
	)
	const reader = new ZipReader(new Uint8ArrayReader(original))
	let opf = ''
	try {
		const entry = (await reader.getEntries()).find(
			(entry) => entry.filename === 'OPS/book.opf',
		)
		if (entry && !entry.directory) opf = await entry.getData(new TextWriter())
	} finally {
		await reader.close()
	}
	const { book } = await extractEpub(
		await epub({
			'OPS/book.opf': opf
				.replace(
					'<manifest>',
					'<manifest><item id="second" href="second.xhtml" media-type="application/xhtml+xml"/>',
				)
				.replace('</spine>', '<itemref idref="second"/></spine>'),
			'OPS/nav.xhtml': xhtml(
				'<nav epub:type="toc"><ol><li><a href="second.xhtml">Later</a></li><li><a href="chapter.xhtml">First</a></li></ol></nav>',
			),
			'OPS/second.xhtml': xhtml('<p>Later text.</p>'),
		}),
	)
	expect(book.volumes[0].chapters.map((chapter) => chapter.title)).toEqual([
		'First',
		'Later',
	])
	expect(book.volumes[0].chapters[1].paragraphs).toEqual(['Later text.'])
})

test.each([
	[{ 'META-INF/container.xml': undefined }, 'Missing EPUB entry'],
	[{ 'OPS/chapter.xhtml': xhtml('') }, 'no extractable text'],
	[{ 'OPS/chapter.xhtml': '<html>' }, 'unclosed tag'],
	[{ 'OPS/images/picture.svg': undefined }, 'Missing EPUB image'],
	[{ '../escape': 'bad' }, 'Unsafe'],
	[
		{
			'OPS/chapter.xhtml': xhtml(
				'<p>Text</p><img src="https://outside.invalid/a.png"/>',
			),
		},
		'External EPUB reference',
	],
	[
		{ 'OPS/chapter.xhtml': '<!DOCTYPE html [<!ENTITY test "bad">]><html/>' },
		'DTD',
	],
])('rejects invalid EPUB input %#', async (overrides, message) => {
	await expect(extractEpub(await epub(overrides))).rejects.toThrow(message)
})

test('an encrypted EPUB entry classifies as epub_encrypted', async () => {
	const files: Record<string, string> = {
		mimetype: 'application/epub+zip',
		'META-INF/container.xml':
			'<container><rootfiles><rootfile full-path="OPS/book.opf"/></rootfiles></container>',
	}
	const zip = new ZipWriter(new Uint8ArrayWriter())
	for (const [path, source] of Object.entries(files))
		await zip.add(path, new TextReader(source))
	await zip.add('OPS/secret.xhtml', new TextReader('<p>secret</p>'), {
		password: 'hunter2',
	})
	const bytes = await zip.close()
	await expect(extractEpub(bytes)).rejects.toMatchObject({
		code: 'epub_encrypted',
	})
})

test('all labels remain human-selected candidates and receive nearby text and bible', async () => {
	const extraction = await extractEpub(await epub())
	for (const label of ['character', 'scene', 'irrelevant'] as const) {
		const captured: string[] = []
		const options = await screeningOptions(
			() => ({ label, reason: 'Synthetic suggestion' }),
			captured,
		)
		const images = await decodeScreeningImages(extraction)
		const { candidates, failures } = await classifyIllustrations(
			images,
			'A red character',
			connection,
			options,
		)
		expect(failures).toEqual([])
		expect(candidates[0]).toMatchObject({ label, selected: false })
		expect(captured).toHaveLength(1)
		expect(requestUserText(captured[0])).toContain('First & bright.')
		expect(requestSystemText(captured[0])).toContain('A red character')
	}
	// An empty image list short-circuits before any request.
	await expect(classifyIllustrations([], '', connection, {})).resolves.toEqual({
		candidates: [],
		failures: [],
	})
})

test('strict visual replay fails closed per image for the missing EPUB classification cassette without network', async () => {
	const extraction = await extractEpub(await epub())
	const fetch = vi.fn(() => {
		throw new Error('Network must not run')
	})
	const images = await decodeScreeningImages(extraction)
	// Per-image failure isolation turns the missing cassette into a failure
	// entry rather than a throw; the network stays untouched either way.
	const { candidates, failures } = await classifyIllustrations(
		images,
		'Synthetic bible',
		connection,
		{ replay: { mode: 'strict', fetch } },
	)
	expect(candidates).toEqual([])
	expect(failures).toHaveLength(1)
	expect(failures[0].archivePath).toBe('OPS/images/picture.svg')
	expect(failures[0].message.length).toBeGreaterThan(0)
	expect(fetch).not.toHaveBeenCalled()
})

test('classification errors are collected per image and never silently discard manual candidates', async () => {
	const extraction = await extractEpub(await epub())
	const images = await decodeScreeningImages(extraction)
	const brokenFetch: typeof globalThis.fetch = async () => {
		throw new Error('invalid classification')
	}
	const directory = await mkdtemp(join(tmpdir(), 'novelive-screening-'))
	screeningDirectories.push(directory)
	const { candidates, failures } = await classifyIllustrations(
		images,
		'',
		connection,
		{ replay: { mode: 'record', directory, fetch: brokenFetch } },
	)
	expect(candidates).toEqual([])
	expect(failures).toHaveLength(1)
	expect(failures[0].archivePath).toBe('OPS/images/picture.svg')
	expect(failures[0].message).toContain('invalid classification')
})

test('classifyIllustrations rethrows AgentRunError cancelled when aborted instead of recording a per-image failure', async () => {
	const extraction = await extractEpub(await epub())
	const images = await decodeScreeningImages(extraction)
	const controller = new AbortController()
	const abortingFetch: typeof globalThis.fetch = async (_input, init) => {
		controller.abort()
		init?.signal?.throwIfAborted()
		throw new DOMException('Aborted', 'AbortError')
	}
	const directory = await mkdtemp(join(tmpdir(), 'novelive-screening-'))
	try {
		await expect(
			classifyIllustrations(images, '', connection, {
				signal: controller.signal,
				replay: { mode: 'record', directory, fetch: abortingFetch },
			}),
		).rejects.toSatisfy(
			(error) => error instanceof AgentRunError && error.kind === 'cancelled',
		)
	} finally {
		await rm(directory, { recursive: true, force: true })
	}
})

test.each([
	{ label: 'character', characterId: 'ada', expected: 'ada' },
	{ label: 'character', characterId: 'unknown', expected: undefined },
	{ label: 'scene', characterId: 'ada', expected: undefined },
] as const)(
	'accepts only known character IDs on character illustrations: $label $characterId',
	async ({ label, characterId, expected }) => {
		const extraction = await extractEpub(await epub())
		const captured: string[] = []
		const options = await screeningOptions(
			() => ({ label, characterId, reason: 'fixture' }),
			captured,
		)
		const images = await decodeScreeningImages(extraction)
		const { candidates, failures } = await classifyIllustrations(
			images,
			'Synthetic bible',
			connection,
			options,
			['ada'],
		)
		expect(failures).toEqual([])
		expect(candidates[0].characterId).toBe(expected)
	},
)

test.each(classificationCases)(
	'imported EPUB illustration screening replays $label through the run journal when its cassette is missing',
	async (sample) => {
		const folder = await mkdtemp(join(tmpdir(), 'novelive-epub-wizard-'))
		screeningDirectories.push(folder)
		try {
			const sourcePath = join(folder, 'fixture.epub')
			const picture = await readFile(
				`${syntheticDirectory}/${sample.label}.png`,
			)
			await writeFile(
				sourcePath,
				await epub({
					// The image lives at the same archive path as the classification
					// fixture so the screening request byte-matches the synthetic
					// cassette: the archive path is part of the prompt context.
					'OPS/book.opf':
						'<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>Synthetic Book</dc:title><dc:language>en</dc:language></metadata><manifest><item id="body" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/><item id="image" href="images/ARCHIVE.svg" media-type="image/svg+xml"/></manifest><spine toc="ncx"><itemref idref="body"/></spine></package>'.replaceAll(
							'ARCHIVE',
							sample.label,
						),
					'OPS/chapter.xhtml': xhtml(
						`<p id="one">${sample.nearby}</p><img src="images/${sample.label}.svg"/>`,
					),
					'OPS/nav.xhtml': xhtml(
						'<nav epub:type="toc"><ol><li><a href="chapter.xhtml#one">Chapter One</a></li></ol></nav>',
					),
					'OPS/toc.ncx': undefined,
					'OPS/images/picture.svg': undefined,
					[`OPS/images/${sample.label}.svg`]: picture,
				}),
			)
			const view = await importFileProject({
				folder,
				sourcePath,
				title: 'Fixture',
				references: [],
			})
			if (view.status !== 'ready') throw new Error('Expected EPUB import')
			await reviseTxtProject(view.projectDir, view.layout, ['illustration-1'])
			const fetch = vi.fn(() => {
				throw new Error('Network must not run')
			})
			const screen = async (
				directory: string,
				model = visualConnection.model,
			) => {
				using project = await Project.open(view.projectDir)
				return await screenImportedIllustrations(
					project,
					sample.bible,
					async () => ({ ...visualConnection, model }),
					{ replay: { mode: 'strict', directory, fetch } },
				)
			}
			const candidate = {
				id: 'illustration-1',
				cachePath: 'source/imports/illustrations/illustration-1.png',
			}
			const screened = {
				fallback: false,
				candidates: [
					{ ...candidate, recommended: sample.label !== 'irrelevant' },
				],
			}
			// The first pass runs against the strict cassette; the run journal
			// records the verdict. The second pass has no cassette at all — the
			// journal replays the finished run, so no request is ever made.
			await expect(screen(syntheticDirectory)).resolves.toEqual(screened)
			await expect(screen(folder)).resolves.toEqual(screened)
			// A different model changes the journal input hash: the miss reaches
			// the strict cassette layer, fails per image, and with nothing
			// classified the screening reports an honest fallback.
			const changed = await screen(folder, 'another-visual-model')
			expect(changed).toMatchObject({
				fallback: true,
				candidates: [{ ...candidate, recommended: false }],
			})
			if (!changed) throw new Error('Expected a screening result')
			expect(typeof changed.error).toBe('string')
			{
				using project = await Project.open(view.projectDir)
				await expect(
					screenImportedIllustrations(
						project,
						sample.bible,
						async () => ({
							...visualConnection,
							model: 'another-visual-model',
						}),
						{
							replay: {
								mode: 'replay',
								directory: folder,
								fetch,
								spend: projectSpend(project.database, caps(0, 0)),
							},
						},
					),
				).rejects.toThrow('超出工程预算')
			}
			expect(fetch).not.toHaveBeenCalled()
		} finally {
			await rm(folder, { recursive: true, force: true })
		}
	},
)

test('bad href in EPUB nav records an epub_nav_bad_href finding without failing extraction', async () => {
	const bytes = await epub({
		'OPS/nav.xhtml': xhtml(
			'<nav epub:type="toc"><ol><li><a href="https://evil.example/ch1.xhtml">Bad</a></li><li><a href="chapter.xhtml#one">Good</a></li></ol></nav>',
		),
	})
	const result = await extractEpub(bytes)
	expect(result.findings).toContainEqual({
		code: 'epub_nav_bad_href',
		note: expect.stringContaining('https://evil.example/ch1.xhtml'),
	})
	expect(result.book.volumes[0].chapters.length).toBeGreaterThanOrEqual(1)
})
