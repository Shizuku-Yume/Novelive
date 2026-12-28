import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deserialize, serialize } from 'node:v8'
import type { CommandInput, CommandOutput } from '../../contract'
import { inspectPictureRange } from '../../domain/usage'
import { isFsError } from '../../fs-error'
import { detectTxtEncoding } from '../../infra/import'
import { combineStructures, fileStem, parseOneSource } from './sources'
import type { ParsedSource } from './types'

const digest = (bytes: Uint8Array) =>
	createHash('sha256').update(bytes).digest('hex')
const file = (dir: string, ref: string) => join(dir, 'import-parses', ref)
// 按哪种文字占多数判断：开头的版权说明、夹带的外文词句不能代表全书。
function languageOf(text: string) {
	const count = (pattern: RegExp) => text.match(pattern)?.length ?? 0
	const kana = count(/[\p{Script=Hiragana}\p{Script=Katakana}]/gu)
	const han = count(/\p{Script=Han}/gu)
	const hangul = count(/\p{Script=Hangul}/gu)
	const latin = count(/\p{Script=Latin}+/gu)
	const most = Math.max(kana + han, hangul, latin)
	if (!most) return 'und'
	if (most === kana + han) return kana > han / 10 ? 'ja' : 'zh'
	return most === hangul ? 'ko' : 'en'
}
function describe(source: ParsedSource) {
	const { book, encoding, sourcePath, format } = source
	const chapters = source.structure.volumes.flatMap((v) => v.chapters)
	const preview =
		chapters[0]?.paragraphs
			.slice(0, 5)
			.map((p) => p.text)
			.join('\n')
			.slice(0, 300) ?? ''
	const longest = chapters.reduce<(typeof chapters)[number] | undefined>(
		(a, b) => (a && a.paragraphs.length >= b.paragraphs.length ? a : b),
		undefined,
	)
	const sample =
		longest?.paragraphs
			.map((p) => p.text)
			.join('\n')
			.slice(0, 5000) ?? ''
	const scores = encoding ? detectTxtEncoding(source.bytes) : []
	const total = scores.reduce((sum, item) => sum + Math.exp(item.score), 0)
	const candidates = scores.map((c) => ({
		encoding: c.encoding,
		preview: c.preview,
		confidence: Math.exp(c.score) / total,
	}))
	const header =
		format === 'txt'
			? new TextDecoder(encoding).decode(source.bytes.subarray(0, 2048))
			: ''
	const author =
		book?.metadata.author ??
		header.match(/^(?:作者|Author)[ \t]*[：:][ \t]*(.+)$/im)?.[1]?.trim()
	return {
		sourcePath,
		format,
		encoding:
			encoding ??
			(format === 'markdown' ? ('utf-8' as const) : ('unicode' as const)),
		confidence:
			candidates.find((c) => c.encoding === encoding)?.confidence ?? 1,
		candidates,
		title:
			book?.metadata.title ??
			header.match(/^(?:书名|Title)[ \t]*[：:][ \t]*(.+)$/im)?.[1]?.trim() ??
			fileStem(sourcePath),
		author: author || null,
		language: book?.metadata.language ?? languageOf(sample),
		preview,
		chapterCount: chapters.length,
		imageCount: book && 'illustrations' in book ? book.illustrations.length : 0,
	}
}

// 只保存解析产物及提图需要的原始字节。引用按内容寻址，不是可由客户端传入的文件路径。
export async function inspectSources(
	dir: string,
	input: CommandInput<'import.inspect'>,
	signal: AbortSignal,
): Promise<CommandOutput<'import.inspect'>> {
	const sources: ParsedSource[] = []
	for (const path of input.sourcePaths ?? [input.sourcePath]) {
		const result = await parseOneSource(path, input.encoding, signal)
		if (result.status === 'encoding')
			return {
				status: 'encoding',
				format: 'txt',
				sourcePath: path,
				candidates: result.candidates,
			}
		if (result.status !== 'ok') return result
		sources.push(result.source)
	}
	signal.throwIfAborted()
	const files = sources.map(describe)
	const { structure } = combineStructures(sources)
	const data = serialize(sources)
	const parseRef = digest(data)
	await mkdir(join(dir, 'import-parses'), { recursive: true, mode: 0o700 })
	const staging = file(dir, randomUUID())
	try {
		await writeFile(staging, data, { flag: 'wx', mode: 0o600, signal })
		signal.throwIfAborted()
		await rename(staging, file(dir, parseRef))
	} finally {
		await rm(staging, { force: true })
	}
	const { sourcePath: _, ...first } = files[0]
	return {
		status: 'ready',
		parseRef,
		...first,
		files,
		chapterCount: files.reduce((n, f) => n + f.chapterCount, 0),
		imageCount: files.reduce((n, f) => n + f.imageCount, 0),
		// 新建和加入系列都按卷建作；本次只启动返回的第一部作品。
		pictures: inspectPictureRange(structure.volumes[0].chapters),
		volumes: structure.volumes.map((v) => ({
			title: v.title,
			chapters: v.chapters.map((c) => c.title),
		})),
	}
}
export async function readParse(
	dir: string,
	ref: string,
	signal: AbortSignal,
): Promise<ParsedSource[]> {
	const data = await readFile(file(dir, ref), { signal }).catch(
		(err: unknown) => {
			if (isFsError(err, 'ENOENT'))
				throw { code: 'not_found', message: '解析记录已移除，请重新识别原文。' }
			throw err
		},
	)
	if (digest(data) !== ref)
		throw { code: 'invalid_state', message: '解析记录已损坏，请重新识别原文。' }
	return deserialize(data)
}
export async function discardParse(dir: string, ref: string) {
	try {
		await rm(file(dir, ref))
		return { discarded: true }
	} catch (err) {
		if (isFsError(err, 'ENOENT')) return { discarded: false }
		throw err
	}
}
