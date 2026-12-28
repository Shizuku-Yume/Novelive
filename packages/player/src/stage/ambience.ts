import type { AmbientSound } from '@novelive/format/script'

export const sampleRate = 16_000
const seconds = 12

/** Each layer excites a band-pass filter with noise. Bursts wrap around the
 * loop point, so even the long gusts have no recurring fade to silence. */
export function ambienceBuffer(context: AudioContext, sound: AmbientSound) {
	const buffer = context.createBuffer(1, seconds * sampleRate, sampleRate)
	const samples = buffer.getChannelData(0)
	let seed = 0x178ae53
	function random() {
		seed ^= seed << 13
		seed ^= seed >>> 17
		seed ^= seed << 5
		return (seed >>> 0) / 4294967296
	}
	function burst(
		start: number,
		duration: number,
		frequency: number,
		q: number,
		level: number,
		attack = 0.3,
	) {
		const angle = (2 * Math.PI * frequency) / sampleRate
		const width = Math.sin(angle) / (2 * q)
		const drive = Math.sqrt(width) / (1 + width)
		const a = (2 * Math.cos(angle)) / (1 + width)
		const b = (width - 1) / (1 + width)
		const length = Math.round(duration * sampleRate)
		let index = Math.floor(start * sampleRate) % samples.length
		let x1 = 0
		let x2 = 0
		let y1 = 0
		let y2 = 0
		for (let i = 0; i < length; i++) {
			const noise = random() - 0.5
			const value = drive * (noise - x2) + a * y1 + b * y2
			x2 = x1
			x1 = noise
			y2 = y1
			y1 = value
			const t = i / length
			const envelope = t < attack ? t / attack : (1 - t) / (1 - attack)
			samples[index++] += level * envelope * envelope * value
			if (index === samples.length) index = 0
		}
	}
	switch (sound) {
		case 'rain':
			// Dense wash behind individual bright splashes.
			for (let i = 0; i < 12; i++) burst(i, 4, 1800, 0.45, 0.8, 0.5)
			for (let i = 0; i < 680; i++)
				burst(
					random() * seconds,
					0.015 + random() * 0.05,
					900 + random() * 3900,
					3,
					0.4 + random(),
					0.04,
				)
			break
		case 'wind':
			for (let i = 0; i < 14; i++) {
				const start = (i * seconds) / 14
				const gust = 2 + random() * 4
				burst(start, gust, 95 + random() * 120, 1.2, 0.8, 0.5)
				burst(start, gust, 380 + random() * 300, 3, 0.15 + random() * 0.3, 0.46)
			}
			break
		case 'crowd':
			// Overlapping, irregular syllable groups with two broad formants.
			for (let i = 0; i < 86; i++) {
				let start = random() * seconds
				const voice = 260 + random() * 420
				const distance = 0.25 + random()
				for (let j = 0; j < 5; j++) {
					const length = 0.14 + random() * 0.26
					burst(start, length, voice + random() * 130, 7, distance)
					burst(start, length, 950 + random() * 1250, 5, distance * 0.32)
					start += length * 0.79
				}
			}
			break
		case 'fire':
			for (let i = 0; i < 36; i++) burst(i / 3, 1.6, 170, 0.6, 0.38)
			for (let i = 0; i < 180; i++) {
				const start = random() * seconds
				burst(
					start,
					0.004 + random() * 0.016,
					2100 + random() * 2200,
					1,
					0.5 + 2 * random(),
					0.02,
				)
				burst(start, 0.06, 380 + random() * 490, 2, 0.55, 0.03)
			}
			break
		case 'insects':
			for (let i = 0; i < 58; i++) {
				const start = random() * seconds
				const band = 3600 + random() * 1600
				const spacing = 0.03 + random() * 0.035
				const count = 3 + Math.floor(random() * 7)
				for (let j = 0; j < count; j++)
					burst(
						start + j * spacing,
						spacing * 0.88,
						band,
						24,
						0.35 + random() * 0.5,
					)
			}
			break
	}
	let energy = 0
	let peak = 0
	for (let i = 0; i < samples.length; i++) {
		energy += samples[i] ** 2
		peak = Math.max(peak, Math.abs(samples[i]))
	}
	// Leave headroom for transients and the independently playing soundtrack.
	const rms = sound === 'insects' ? 0.009 : 0.018
	const gain = Math.min(0.25 / peak, rms * Math.sqrt(samples.length / energy))
	for (let i = 0; i < samples.length; i++) samples[i] *= gain
	return buffer
}
