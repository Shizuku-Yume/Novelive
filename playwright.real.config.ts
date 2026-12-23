import { dirname, join } from 'node:path'
import { defineConfig } from '@playwright/test'
import {
	ramDirectory,
	realOutputDirectory,
	rejectReporterOverrides,
} from './tests/e2e-real/credential-safety'

// 报告器在配置加载后即创建：写盘报告器（PW_TEST_REPORTER、CLI 覆盖）必须在此拒绝。
rejectReporterOverrides()
const outputDir = realOutputDirectory()
// Playwright's own temporary files also belong to the verified RAM run.
process.env.TMPDIR = ramDirectory(join(dirname(outputDir), 'tmp'))
process.env.TMP = process.env.TMPDIR
process.env.TEMP = process.env.TMPDIR
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1'

export default defineConfig({
	globalSetup: './tests/headless-display.ts',
	testDir: './tests/e2e-real',
	testMatch: '**/*.spec.ts',
	outputDir,
	globalTeardown: './tests/e2e-real/ram-teardown.ts',
	preserveOutput: 'never',
	workers: 1,
	retries: 0,
	reporter: 'list',
	timeout: 0,
	expect: { timeout: 15_000 },
	use: { screenshot: 'off', trace: 'off', video: 'off' },
})
