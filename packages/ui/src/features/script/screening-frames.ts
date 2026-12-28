import type { ScreeningFinding } from '@novelive/creator/contract'
import { type Beat, nameplate } from '@novelive/format/script'
import { mountPlayerStage } from '@novelive/player'
import { stageCaptureRect } from '../playback'
import { assetUrl, compile, type Editor, type Scene } from './document'

export type Frame = {
	phase: 'before' | 'during' | 'after' | 'next' | 'wait'
	ordinal: number
	dialogue: string
	png: string
}
const paint = () =>
	new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))

/** A separate, visible player: never touches the reader's progress or the draft player. */
export async function screeningFrames(
	host: HTMLDivElement,
	editor: Editor,
	scenes: Scene[],
	finding: ScreeningFinding,
	signal: AbortSignal,
) {
	const capture = window.novelive.host.captureStage
	if (!capture) throw new Error('Stage capture unavailable')
	const compiled = compile(editor, scenes)
	const beats = compiled.flatMap(({ beats }) => beats)
	const target = compiled
		.find(({ scene }) => scene.id === finding.sceneId)
		?.beats.find((b) => b.line?.id === finding.from)
	if (!target) throw new Error('Missing sentence')
	const at = beats.indexOf(target)
	const prior = beats.slice(0, at).findLastIndex((b) => b.line?.type === 'text')
	const next =
		finding.comparison && finding.context.length === 2
			? -1
			: beats.findIndex((b, i) => i > at && b.line?.type === 'text')
	// Never insert a lead-in: the renderer skips transitions on its very first commit.
	const start = Math.max(0, prior)
	const clip = beats
		.slice(start, next < 0 ? at + 1 : next + 1)
		.map((beat) => ({ ...beat, advance: { kind: 'click' } as const }))
	const assets = new Map(editor.registry.entries.map((e) => [e.id, e]))
	const config = await window.novelive.call('config.get', {}).promise
	signal.throwIfAborted()
	host.dataset.characterLighting = String(
		'configError' in config ||
			config.playerDefaults?.characterLighting !== false,
	)
	const stage = await mountPlayerStage(host, {
		resolveAsset(id) {
			const entry = assets.get(id)
			if (!entry) throw new Error('Missing asset')
			return assetUrl(entry.path)
		},
		stature: (id) => assets.get(id)?.stature,
	})
	const frames: Frame[] = []
	let failed: unknown
	let active: Beat | undefined
	let started = 0
	const guard = () => {
		signal.throwIfAborted()
		if (failed) throw failed
	}
	try {
		guard()
		await stage.play({
			silent: true,
			scenes: [{ scene: compiled[0].scene, beats: clip }],
			chapterId: editor.chapter.chapterId,
			initialActions: beats.slice(0, start).flatMap((b) => b.actions),
			speakerNames: editor.speakerNames,
			customMarks: editor.settings.customMarks,
			onBeat: (beat) => {
				active = beat
				started = performance.now()
			},
			onError: (error) => {
				failed = error
			},
			onAssetFailure: (error) => {
				failed = error
			},
		})
		guard()
		const surface = host.querySelector<HTMLElement>('.nl-player-stage')
		if (!surface) throw new Error('Stage missing')
		const frame = async (phase: Frame['phase'], dialogue: string) => {
			guard()
			const bounds = surface.getBoundingClientRect()
			const rect = stageCaptureRect(bounds, {
				width: innerWidth,
				height: innerHeight,
			})
			if (
				!rect.width ||
				!rect.height ||
				bounds.x < 0 ||
				bounds.y < 0 ||
				bounds.right > innerWidth ||
				bounds.bottom > innerHeight
			)
				throw new Error('Stage clipped')
			for (const x of [0.05, 0.5, 0.95])
				for (const y of [0.05, 0.5, 0.95])
					if (
						!host.contains(
							document.elementFromPoint(
								bounds.x + bounds.width * x,
								bounds.y + bounds.height * y,
							),
						)
					)
						throw new Error('Stage obscured')
			const png = await capture(rect)
			guard()
			if (!png.startsWith('data:image/png;base64,'))
				throw new Error('Missing frame')
			frames.push({ phase, dialogue, png, ordinal: frames.length + 1 })
		}
		async function until(done: () => boolean) {
			while (!done()) {
				guard()
				await paint()
			}
			guard()
		}
		const duration = (beat: Beat) =>
			Math.max(
				0,
				...beat.actions.map((a) =>
					a.args.transition === 'none'
						? 0
						: Number(a.args.duration ?? 0) * 1000,
				),
			)
		for (const [i, beat] of clip.entries()) {
			if (i > 0) {
				host.click()
				await until(() => active === beat)
			}
			const index = start + i
			const line = beat.line
			const phase =
				index === prior
					? 'before'
					: index === at
						? 'after'
						: index === next
							? 'next'
							: line?.type === 'wait' && line.seconds !== 0
								? 'wait'
								: undefined
			const dialogue =
				line?.type === 'text'
					? [
							nameplate(line, editor.speakerNames[line.speaker ?? '']),
							line.content
								.map((part) => (part.type === 'text' ? part.text : ''))
								.join(''),
						]
							.filter(Boolean)
							.join(': ')
					: ''
			const motion = i > 0 && index <= at ? duration(beat) : 0
			if (motion > 0) {
				await until(
					() =>
						performance.now() - started >= motion / 2 ||
						surface.ariaBusy !== 'true',
				)
				if (surface.ariaBusy === 'true') await frame('during', dialogue)
			}
			await until(() => {
				if (surface.ariaBusy === 'true') return false
				const text =
					surface.querySelector<HTMLElement>('.nl-player-text')?.dataset
				// A manual page break waits for a click even after all the glyphs on that page are visible.
				if (text && Number(text.page) < Number(text.pages)) host.click()
				return text?.textFinished !== 'false'
			})
			const waitUntil =
				line?.type === 'wait' && line.seconds
					? performance.now() + line.seconds * 1000
					: undefined
			if (phase) {
				await paint()
				await paint()
				await frame(phase, dialogue)
			}
			if (waitUntil) await until(() => performance.now() >= waitUntil)
		}
		return frames
	} finally {
		await stage.destroy()
	}
}
