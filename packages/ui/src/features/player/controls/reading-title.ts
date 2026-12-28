import type { ControlFrame } from '../../playback'

/** 预览不会接管剧本计时器，只在文字和演出都停下来等点击时开放。 */
export function waitingForReadingClick(
	frame: ControlFrame | undefined,
	chapterId: string,
	stageBusy: boolean,
	automatic: boolean,
) {
	return (
		!automatic &&
		!stageBusy &&
		frame?.position?.chapterId === chapterId &&
		frame.ready &&
		frame.pageReady === true &&
		frame.scripted === false &&
		!frame.ended
	)
}
