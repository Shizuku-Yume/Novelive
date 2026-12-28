import { lstat, open, realpath } from 'node:fs/promises'
import { extname, isAbsolute } from 'node:path'
import type { MusicTrack } from '@novelive/format/model'

export const maxMusicBytes = 32 * 1024 * 1024

function localPath(path: string) {
	return (
		isAbsolute(path) &&
		!/^[/\\]{2}/.test(path) &&
		!path.includes('\0') &&
		(process.platform !== 'win32' || /^[a-z]:[/\\][^:]+$/i.test(path))
	)
}

export async function readLocalMusic(path: string): Promise<{
	bytes: Buffer
	extension: MusicTrack['extension']
}> {
	const extension = extname(path).slice(1).toLowerCase()
	if (extension !== 'wav' && extension !== 'mp3' && extension !== 'ogg')
		throw new Error('请选择 WAV、MP3 或 OGG 音频。')
	if (!localPath(path) || !localPath(await realpath(path)))
		throw new Error('请选择本地音频文件。')
	if (!(await lstat(path)).isFile()) throw new Error('请选择本地音频文件。')
	await using file = await open(path, 'r')
	const { size } = await file.stat()
	if (size === 0 || size > maxMusicBytes)
		throw new Error('请选择不超过 32 MB 的非空音频。')
	// 即使源文件在选择后被追加，也不读取超过上限的内容。独占缓冲区供桌面端解码。
	const bytes = Buffer.allocUnsafeSlow(size)
	let offset = 0
	while (offset < size) {
		const { bytesRead } = await file.read(bytes, offset, size - offset)
		if (!bytesRead) throw new Error('音频文件已变化，请重新选择。')
		offset += bytesRead
	}
	return { bytes, extension }
}
