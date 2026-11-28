import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ReactNode } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, describe, expect, test } from 'vitest'
// 注入最小 DOM（见 fixtures/mini-dom.ts）；必须在任何 React 求值之前。
import '../fixtures/mini-dom'
import {
	createConfigStore,
	type MaskedConfig,
} from '../../packages/creator/src/config'
import { createTestCipher } from '../fixtures/test-cipher'

// DOM 全局就绪之后再加载 React 全家桶（canUseDOM 在模块加载时固定）。
const { act, createElement: h } = await import('react')
const { createRoot } = await import('react-dom/client')

const mounted: { unmount(): Promise<void> }[] = []

async function mount(node: ReactNode) {
	const host = document.createElement('div')
	document.body.appendChild(host)
	const root: Root = createRoot(host)
	await act(async () => {
		root.render(node)
	})
	const view = {
		host,
		async unmount() {
			await act(async () => {
				root.unmount()
			})
			host.remove()
		},
	}
	mounted.push(view)
	return view
}

afterEach(async () => {
	while (mounted.length) await mounted.pop()?.unmount()
	document.body.innerHTML = ''
})

/**
 * Builds an authentic masked config through the real config store so the
 * snapshot shape never drifts from the contract the settings page consumes.
 * `keychainAvailable` is the constructor input the host passes down from the
 * desktop main process.
 */
async function snapshot(keychainAvailable: boolean) {
	const userData = await mkdtemp(join(tmpdir(), 'novelive-notice-'))
	try {
		const store = createConfigStore(
			userData,
			createTestCipher(),
			keychainAvailable,
		)
		const config = await store.get()
		if ('configError' in config) throw new Error(config.configError.reason)
		return config
	} finally {
		await rm(userData, { recursive: true, force: true })
	}
}

async function renderSettings(config: MaskedConfig) {
	const [{ MemoryRouter, Routes, Route, Outlet }, { ModelSettingsPage }] =
		await Promise.all([
			import('react-router-dom'),
			import('../../packages/ui/src/pages/settings/models/ModelSettingsPage'),
		])
	// The settings page only reads host state for edge surfaces (log dir,
	// home dir); the notice itself is driven purely by the config snapshot.
	if (!('novelive' in window)) {
		Object.defineProperty(window, 'novelive', {
			value: {
				host: {
					appState: () =>
						Promise.resolve({
							creator: 'ready',
							generation: 1,
							breakerOpen: false,
							logDir: '/tmp/logs',
							homeDir: '/tmp/home',
						}),
				},
			},
			configurable: true,
		})
	}
	const host = {
		config,
		updateConfig: () => Promise.resolve(config),
		resetConfig: () => Promise.resolve(),
		migrateLegacyProviders: () => Promise.resolve(config),
	}
	function ShellOutlet() {
		return h(Outlet, { context: host })
	}
	return mount(
		h(
			MemoryRouter,
			{ initialEntries: ['/settings/models'] },
			h(
				Routes,
				null,
				h(
					Route,
					{ element: h(ShellOutlet) },
					h(Route, { path: '/settings/models', element: h(ModelSettingsPage) }),
				),
			),
		),
	)
}

describe('M0 secret storage warning in model settings', () => {
	test('shows the keychain-unavailable notice when the keychain does not protect secrets', async () => {
		const view = await renderSettings(await snapshot(false))
		const notice = view.host.querySelector(
			'[data-testid="secret-storage-warning"]',
		)
		expect(notice).toBeTruthy()
		expect(notice?.textContent).toContain('系统钥匙串不可用')
	})

	test('hides the notice when the OS keychain protects secrets', async () => {
		const view = await renderSettings(await snapshot(true))
		expect(
			view.host.querySelector('[data-testid="secret-storage-warning"]'),
		).toBeFalsy()
	})
})
