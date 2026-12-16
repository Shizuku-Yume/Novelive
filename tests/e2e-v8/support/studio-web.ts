// Run with node --import tsx tests/e2e-v8/support/studio-web.ts.
// Use a fresh creator data directory per spec and the same-origin cache path
// (Chromium enforces Cross-Origin-Resource-Policy on generated assets).
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { createServer } from 'vite'
import { startDevBridge } from '../../../tools/dev-bridge/src/server'
import { viteFileUrl } from '../../../tools/dev-bridge/src/vite-url'

const root = resolve(import.meta.dirname, '../../..')
const bridge = await startDevBridge({
	dataDir: await mkdtemp(resolve(tmpdir(), 'v8-studio-')),
	wsPort: 8833,
	httpPort: 8834,
	origin: 'http://127.0.0.1:5333',
})
try {
	const vite = await createServer({
		configFile: false,
		root: resolve(root, 'packages/ui'),
		server: {
			host: '127.0.0.1',
			port: 5333,
			strictPort: true,
			proxy: {
				'/cache': { target: 'http://127.0.0.1:8834', changeOrigin: true },
			},
			fs: { allow: [root] },
		},
		plugins: [
			react(),
			{
				name: 'novelive-browser-bridge',
				transformIndexHtml: {
					order: 'pre',
					handler: () => [
						{
							tag: 'script',
							attrs: {
								type: 'module',
								src: viteFileUrl(
									new URL('./studio-client.ts', import.meta.url),
								),
							},
							injectTo: 'head-prepend',
						},
					],
				},
			},
		],
	})
	await vite.listen()
	vite.printUrls()
	for (const signal of ['SIGINT', 'SIGTERM'] as const) {
		process.once(signal, async () => {
			await Promise.all([bridge.close(), vite.close()])
		})
	}
} catch (error) {
	await bridge.close()
	throw error
}
