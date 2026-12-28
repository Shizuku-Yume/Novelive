export {
	type BeatCue,
	type PlaybackBeat,
	type PlayerText,
	type SentenceRef,
	toPlaybackBeats,
} from '@novelive/format/playback'

export interface PlayerSettings {
	textMillisecondsPerCharacter: number
	autoPlaySpeedMultiplier: number
	fontSize: number
	dialogueOpacity: number
	dialogueStyle: string
	skipRead: boolean
	characterLighting: boolean
	muted: boolean
	ambienceEnabled: boolean
	musicEnabled: boolean
	fullscreen: boolean
}

/** 宿主在首帧前通过舞台的样式与数据属性覆盖。 */
export const playerPlaybackDefaults = {
	/*
	 * 70 ms/字（约 14 字/秒）。30 ms 时中文旁白一行不到半秒就铺完，实测
	 * 阅读跟不上；默认值取中文默认阅读速度的量级，玩家仍可在播放器里用
	 * 速度滑杆覆盖（滑杆映射见 controls/controller.ts）。
	 */
	textMillisecondsPerCharacter: 70,
	autoPlaySpeedMultiplier: 1,
	muted: false,
	ambienceEnabled: false,
	musicEnabled: true,
} as const
