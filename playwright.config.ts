import { defineConfig } from '@playwright/test'

const x11WmSpecs = [
	'**/m4-window-state.spec.ts',
	'**/m4-single-instance.spec.ts',
]

export default defineConfig({
	globalSetup: './tests/headless-display.ts',
	testDir: './tests/e2e',
	projects: [
		{
			name: 'default',
			testIgnore: x11WmSpecs,
		},
		{
			name: 'x11-wm',
			testMatch: x11WmSpecs,
			fullyParallel: false,
		},
	],
})
