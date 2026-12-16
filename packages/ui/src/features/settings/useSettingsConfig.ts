import type { CommandOutput } from '@novelive/creator/contract'
import { useEffect, useState } from 'react'
import {
	hostState,
	onConfigChanged,
	onCreatorDown,
	onCreatorReady,
	readConfig,
} from './api'

export function useSettingsConfig() {
	const [config, setConfig] = useState<CommandOutput<'config.get'>>()
	const [ready, setReady] = useState(false)
	useEffect(() => {
		let active = true
		let revision = 0
		const load = async () => {
			const current = ++revision
			setReady(true)
			const value = await readConfig()
			if (active && revision === current) setConfig(value)
		}
		const offConfig = onConfigChanged(load)
		const offReady = onCreatorReady(load)
		const offDown = onCreatorDown(() => {
			revision++
			setReady(false)
		})
		void hostState().then((status) => {
			if (active && revision === 0 && status.creator === 'ready') return load()
		})
		return () => {
			active = false
			offConfig()
			offReady()
			offDown()
		}
	}, [])
	return { config, setConfig, ready }
}
