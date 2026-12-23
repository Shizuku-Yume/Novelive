import { configDefaults, defineConfig } from 'vitest/config'

export default defineConfig({
	test: {
		testTimeout: 30_000,
		// 断线用例不等真实的重连间隔。
		env: { NL_RECONNECT_MS: '250,500' },
		exclude: [
			...configDefaults.exclude,
			...(process.env.NL_REAL === '1' ? [] : ['tests/unit/v8/w2-real.test.ts']),
		],
		include: [
			'tests/unit/**/*.test.ts',
			'tests/integration/**/*.test.ts',
			'packages/player/src/stage/*.test.ts',
			...(process.env.NL_REPLAY === 'record' ||
			process.env.NL_STYLE_REPLAY === '1' ||
			process.env.NL_OWNER_BOOK_SELECTION_STUB
				? ['tests/acceptance/**/*.test.ts']
				: []),
		],
	},
})
