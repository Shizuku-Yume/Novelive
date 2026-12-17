import type { NoveliveEvents, WindowState } from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import {
	getDesktopWindow,
	hostState,
	onCreatorDown,
	onCreatorReady,
	onCreatorSlow,
	onWindowClosePrompt,
	respondToWindowClose,
	restartCreator,
} from './api'

export function useDesktopWindow() {
	const frame = getDesktopWindow()
	const [state, setState] = useState<WindowState>({
		maximized: false,
		fullscreen: false,
	})
	useEffect(() => {
		if (!frame) return
		void frame.state().then(setState)
		return frame.onState(setState)
	}, [frame])
	return {
		available: Boolean(frame),
		platform: frame?.platform,
		state,
		minimize: () => frame?.minimize(),
		toggleMaximize: () => frame?.toggleMaximize(),
		close: () => frame?.close(),
	}
}

export function useClosePrompt() {
	const [open, setOpen] = useState(false)
	const [remember, setRemember] = useState(false)
	const [busy, setBusy] = useState(false)
	useEffect(
		() =>
			onWindowClosePrompt(() => {
				setRemember(false)
				setBusy(false)
				setOpen(true)
			}),
		[],
	)
	const respond = (choice: 'tray' | 'quit' | 'cancel') => {
		if (busy) return
		setOpen(false)
		if (choice === 'cancel') {
			void respondToWindowClose('cancel', false)
			return
		}
		setBusy(true)
		void respondToWindowClose(choice, remember)?.finally(() => setBusy(false))
	}
	return { open, remember, setRemember, busy, respond }
}

export function useCreatorSlowNotice() {
	const [notice, setNotice] = useState<
		NoveliveEvents['creator.down']['reason'] | 'slow' | 'failed'
	>()
	const [restartError, setRestartError] = useState(false)
	const [restarting, setRestarting] = useState(false)
	useEffect(() => {
		let initial = true
		const show = (next: typeof notice) => {
			initial = false
			setRestarting(false)
			setNotice(next)
			setRestartError(false)
		}
		const offSlow = onCreatorSlow(() => show('slow'))
		const offReady = onCreatorReady(() => show(undefined))
		const offDown = onCreatorDown(({ reason }) => show(reason ?? 'failed'))
		void hostState().then(({ creator }) => {
			if (initial && creator === 'failed') show('failed')
		})
		return () => {
			initial = false
			offSlow()
			offReady()
			offDown()
		}
	}, [])
	const restart = async () => {
		setRestartError(false)
		setRestarting(true)
		try {
			await restartCreator()
		} catch (error) {
			console.error('novelive: unable to restart creator', error)
			setRestartError(true)
			setRestarting(false)
		}
	}
	return { notice, restartError, restarting, restart }
}
