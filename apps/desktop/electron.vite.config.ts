import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'

const renderer = resolve(import.meta.dirname, '../../packages/ui')

export default defineConfig({
	// `dependencies` are the packages loaded from node_modules at runtime and
	// the only ones electron-builder ships; everything else, the workspace
	// packages included, is bundled into out/.
	main: {
		build: {
			rollupOptions: {
				input: {
					index: 'src/main/index.ts',
					creator: '../../packages/creator/src/entry.ts',
				},
			},
		},
	},
	preload: {
		build: {
			rollupOptions: { output: { format: 'cjs', entryFileNames: 'index.cjs' } },
		},
	},
	renderer: {
		root: renderer,
		base: './',
		plugins: [react()],
		build: {
			outDir: resolve(import.meta.dirname, 'out/renderer'),
			rollupOptions: { input: resolve(renderer, 'index.html') },
		},
	},
})
