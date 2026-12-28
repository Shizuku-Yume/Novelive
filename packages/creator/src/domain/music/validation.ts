import type { MusicTrack } from '@novelive/format/model'
import { maxMusicBytes } from '../../infra/music'
import { DomainProjectError } from '../project'

export function musicPath(track: Pick<MusicTrack, 'contentId' | 'extension'>) {
	return `assets/music/${track.contentId}.${track.extension}`
}

// 桌面选择器另用 Chromium 实际解码。工程命令和离线发布也须独立校验容器，
// 不能把只有文件头、被截断或改后缀的文件当作配乐。
function wave(data: Buffer) {
	if (
		data.length < 44 ||
		data.toString('latin1', 0, 4) !== 'RIFF' ||
		data.toString('latin1', 8, 12) !== 'WAVE' ||
		data.readUInt32LE(4) + 8 !== data.length
	)
		return false
	let frame = 0
	let samples = 0
	for (let at = 12; at + 8 <= data.length; ) {
		const name = data.toString('latin1', at, at + 4)
		const size = data.readUInt32LE(at + 4)
		at += 8
		if (at + size > data.length) return false
		if (name === 'fmt ') {
			if (size < 16) return false
			const codec = data.readUInt16LE(at)
			const channels = data.readUInt16LE(at + 2)
			const rate = data.readUInt32LE(at + 4)
			const bits = data.readUInt16LE(at + 14)
			frame = data.readUInt16LE(at + 12)
			if (
				![1, 3, 65534].includes(codec) ||
				!channels ||
				!rate ||
				!bits ||
				frame !== channels * Math.ceil(bits / 8) ||
				data.readUInt32LE(at + 8) !== rate * frame
			)
				return false
		} else if (name === 'data') samples = size
		at += size + (size & 1)
	}
	return frame > 0 && samples > 0 && samples % frame === 0
}

const mpeg1Rates = [
	0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
]
const mpeg2Rates = [
	0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160,
]
const frequencies = [44100, 48000, 32000]

function mp3(data: Buffer) {
	let at = 0
	if (data.toString('latin1', 0, 3) === 'ID3') {
		if (data.length < 10) return false
		for (let i = 6; i < 10; i++) {
			if (data[i] > 127) return false
			at = at * 128 + data[i]
		}
		at += 10
	}
	let frames = 0
	while (at + 4 <= data.length) {
		if (data[at] !== 255 || (data[at + 1] & 0xe6) !== 0xe2) break
		const version = (data[at + 1] >> 3) & 3
		const flags = data[at + 2]
		const rate = (version === 3 ? mpeg1Rates : mpeg2Rates)[flags >> 4]
		const frequency = frequencies[(flags >> 2) & 3]
		if (version === 1 || !rate || !frequency) return false
		const factor = version === 0 ? 288000 : 144000
		at += Math.floor((factor * rate) / frequency) + ((flags >> 1) & 1)
		if (at > data.length) return false
		frames++
	}
	return (
		frames > 0 &&
		(at === data.length ||
			data.toString('latin1', at, at + 3) === 'TAG' ||
			data.toString('latin1', at, at + 8) === 'APETAGEX')
	)
}

function ogg(data: Buffer) {
	let pages = 0
	let at = 0
	while (at + 27 <= data.length) {
		if (data.toString('latin1', at, at + 5) !== 'OggS\0') return false
		const end = at + 27 + data[at + 26]
		if (end > data.length) return false
		let next = end
		for (let i = at + 27; i < end; i++) next += data[i]
		if (next > data.length) return false
		if (
			pages === 0 &&
			(!(data[at + 5] & 2) ||
				(data.toString('latin1', end, end + 8) !== 'OpusHead' &&
					data.toString('latin1', end, end + 7) !== '\x01vorbis'))
		)
			return false
		pages++
		if (next === data.length)
			return (
				pages > 1 && !!(data[at + 5] & 4) && data.readBigInt64LE(at + 6) > 0n
			)
		at = next
	}
	return false
}

export function assertMusicBytes(
	bytes: Uint8Array,
	extension: MusicTrack['extension'],
) {
	const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
	if (data.length > maxMusicBytes || !{ wav: wave, mp3, ogg }[extension](data))
		throw new DomainProjectError(
			'invalid_document',
			'配乐格式无效或音频内容不完整。',
		)
}
