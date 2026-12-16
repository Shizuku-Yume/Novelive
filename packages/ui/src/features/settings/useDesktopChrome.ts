import type { WindowState } from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import {
	getDesktopWindow,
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
	const [slow, setSlow] = useState(false)
	const [restartError, setRestartError] = useState(false)
	const [restarting, setRestarting] = useState(false)
	useEffect(() => {
		const offSlow = onCreatorSlow(() => {
			setSlow(true)
			setRestartError(false)
		})
		const offReady = onCreatorReady(() => setSlow(false))
		const offDown = onCreatorDown(() => setSlow(false))
		return () => {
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
			setSlow(false)
		} catch (error) {
			console.error('novelive: unable to restart creator', error)
			setRestartError(true)
		} finally {
			setRestarting(false)
		}
	}
	return { slow, restartError, restarting, restart }
}
