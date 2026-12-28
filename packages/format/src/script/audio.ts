import type { AmbientSound } from './grammar'
import type { Scene, ScriptLine, StageAction } from './schema'

export interface SceneAudio {
	sound?: AmbientSound
	music?: string
}

type AudioAction = StageAction &
	(
		| { name: 'sound'; args: { preset: AmbientSound | 'none' } }
		| { name: 'music'; args: { track: string } }
	)

export function isAudioAction(line: ScriptLine): line is AudioAction {
	return (
		line.type === 'action' && (line.name === 'sound' || line.name === 'music')
	)
}

/** An explicit stop still uses audio syntax; only a legacy opening returns undefined. */
export function sceneAudio(scene: Scene): SceneAudio | undefined {
	let audio: SceneAudio | undefined
	for (const line of scene.lines) {
		if (line.type !== 'action') break
		if (!isAudioAction(line)) continue
		audio ??= {}
		if (line.name === 'sound') {
			if (line.args.preset !== 'none') audio.sound = line.args.preset
		} else if (line.args.track !== 'none') audio.music = line.args.track
	}
	return audio
}
