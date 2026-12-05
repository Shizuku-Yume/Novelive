import { PackageOpen } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useToast } from '../components/Toast'
import { scoped } from '../i18n'
import { runNavigationWithViewTransition } from './route-transition'

const t = scoped('shell')

/**
 * Host-driven navigation: system-notification clicks and package opens ask
 * the shell to show a location. Notification clicks are explicit user intent
 * and navigate directly; a package open while the user is deep inside a work
 * must not yank them out of the player/editor — it surfaces as a toast with
 * a 前往查看 action instead (IPC-25). Delivery is state-driven, not purely
 * event-driven: the main process can send `package.open` before React has
 * mounted a single listener (or while the window is still loading), so on
 * every entry into a non-library route the shell also pulls the pending
 * state non-destructively — a stranded open surfaces as the same toast
 * instead of waiting for the user to happen onto the library. Consumption
 * itself happens only in the library's import flow via `takeOpenFile`.
 */
export function useShellNavigation() {
	const navigate = useNavigate()
	const { pathname } = useLocation()
	const toast = useToast()
	/** Set while one package-open toast is outstanding — never stack two. */
	const toastShown = useRef(false)

	useEffect(() => {
		return window.novelive.on('shell.navigate', ({ path }) => {
			if (typeof path === 'string' && path.startsWith('/'))
				runNavigationWithViewTransition(() => navigate(path))
		})
	}, [navigate])

	useEffect(() => {
		if (pathname === '/') {
			// The library's import flow owns consumption on this route; the
			// next departure re-checks pending state and re-toasts honestly.
			toastShown.current = false
			return
		}
		let active = true
		const notify = () => {
			if (!active || toastShown.current) return
			toastShown.current = true
			toast(t('收到待导入的作品包'), PackageOpen, {
				label: t('前往查看'),
				run: () => runNavigationWithViewTransition(() => navigate('/')),
			})
		}
		// Pull the state first: an open delivered before this effect ran is
		// indistinguishable from a fresh one and must surface identically.
		// The `active` guard drops resolutions that arrive after the user
		// already navigated away — by then the library owns the delivery.
		void window.novelive.host.installed?.hasOpenFile().then((pending) => {
			if (pending) notify()
		})
		const unsubscribe = window.novelive.on('package.open', notify)
		return () => {
			active = false
			unsubscribe()
		}
	}, [navigate, pathname, toast])
}
