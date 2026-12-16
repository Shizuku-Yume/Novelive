import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

interface BoundaryViolation {
	rule: string
	file: string
	line: number
	message: string
	specifier?: string
	lines?: number
	limit?: number
}

interface BoundaryResult {
	ok: boolean
	violations: BoundaryViolation[]
}

interface CheckBoundariesModule {
	checkBoundaries(options: { rootDir: string }): BoundaryResult
}

const scriptUrl = new URL('../../scripts/check-boundaries.mjs', import.meta.url)
const scriptPath = fileURLToPath(scriptUrl)
const repoRoot = fileURLToPath(new URL('../../', import.meta.url))

// Strict tsc runs without allowJs, so a static .mjs import cannot be typed;
// annotating the dynamic module load keeps this test inside those compiler settings.
const boundaryModule: CheckBoundariesModule = await import(scriptUrl.href)
const checkBoundaries = boundaryModule.checkBoundaries

const tempDirs: string[] = []

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()
		if (dir) rmSync(dir, { recursive: true, force: true })
	}
})

function createFixture(files: Record<string, string>): string {
	const rootDir = mkdtempSync(join(tmpdir(), 'novelive-boundaries-'))
	tempDirs.push(rootDir)
	for (const [file, contents] of Object.entries(files)) {
		const target = join(rootDir, file)
		mkdirSync(dirname(target), { recursive: true })
		writeFileSync(target, contents)
	}
	return rootDir
}

function packageManifest(name: string): string {
	return `{
	"name": "${name}"
}
`
}

function importFrom(specifier: string): string {
	return `import { value } from '${specifier}'
`
}

const creatorSkeleton: Record<string, string> = {
	'packages/creator/package.json': packageManifest('@novelive/creator'),
	'packages/creator/src/infra/index.ts': '',
	'packages/creator/src/infra/config/index.ts': '',
	'packages/creator/src/domain/index.ts': '',
	'packages/creator/src/domain/project/index.ts': '',
	'packages/creator/src/agent-runtime/index.ts': '',
	'packages/creator/src/crew/index.ts': '',
	'packages/creator/src/contract/index.ts': '',
	'packages/creator/src/app/index.ts': '',
}

const uiSkeleton: Record<string, string> = {
	'packages/ui/package.json': packageManifest('@novelive/ui'),
	'packages/ui/src/features/crew/index.ts': '',
	'packages/ui/src/features/editor/index.ts': '',
}

interface ExpectedViolation {
	rule: string
	file: string
	line: number
	specifier?: string
}

function expectViolations(
	result: BoundaryResult,
	expected: ExpectedViolation[],
): void {
	expect(result.ok).toBe(false)
	expect(result.violations).toHaveLength(expected.length)
	for (const [index, expectedViolation] of expected.entries()) {
		const actual = result.violations[index]
		expect(actual.rule).toBe(expectedViolation.rule)
		expect(actual.file).toBe(expectedViolation.file)
		expect(actual.line).toBe(expectedViolation.line)
		expect(actual.specifier).toBe(expectedViolation.specifier)
		expect(actual.message).toBeTruthy()
		if (expectedViolation.specifier) {
			expect(actual.message).toContain(expectedViolation.specifier)
		}
	}
}

function expectClean(result: BoundaryResult): void {
	expect(result.ok).toBe(true)
	expect(result.violations).toEqual([])
}

describe('no-cross-package-relative', () => {
	const crossPackageCases: Array<{
		name: string
		source: string
		specifier: string
	}> = [
		{
			name: 'static player import',
			source: `import { playback } from '../../../player/src/contract/playback'
`,
			specifier: '../../../player/src/contract/playback',
		},
		{
			name: 'static format type import',
			source: `import type { Grammar } from '../../../format/src/script/grammar'
`,
			specifier: '../../../format/src/script/grammar',
		},
		{
			name: 're-export',
			source: `export { playback } from '../../../player/src/contract/playback'
`,
			specifier: '../../../player/src/contract/playback',
		},
		{
			name: 'dynamic import',
			source: `export const load = () => import('../../../player/src/contract/playback')
`,
			specifier: '../../../player/src/contract/playback',
		},
		{
			name: 'import type node',
			source: `export type Playback = import('../../../player/src/contract/playback').Playback
`,
			specifier: '../../../player/src/contract/playback',
		},
		{
			name: 'require call',
			source: `const playback = require('../../../player/src/contract/playback')
`,
			specifier: '../../../player/src/contract/playback',
		},
		{
			name: 'import equals require',
			source: `import playback = require('../../../player/src/contract/playback')
`,
			specifier: '../../../player/src/contract/playback',
		},
	]

	for (const testCase of crossPackageCases) {
		it(`rejects a ${testCase.name} escaping its package root`, () => {
			const file = 'packages/creator/src/share/installed.ts'
			const rootDir = createFixture({
				'packages/creator/package.json': packageManifest('@novelive/creator'),
				[file]: testCase.source,
			})

			expectViolations(checkBoundaries({ rootDir }), [
				{
					rule: 'no-cross-package-relative',
					file,
					line: 1,
					specifier: testCase.specifier,
				},
			])
		})
	}

	it('allows a relative import that remains inside the package root', () => {
		const rootDir = createFixture({
			'packages/creator/package.json': packageManifest('@novelive/creator'),
			'packages/creator/src/app/runtime.ts': importFrom('../contract/playback'),
			'packages/creator/src/contract/playback.ts': '',
		})

		expectClean(checkBoundaries({ rootDir }))
	})
})

describe('package-dag', () => {
	const sourceCases: Array<{
		name: string
		packageDir: string
		packageName: string
		file: string
		specifier: string
	}> = [
		{
			name: 'player importing creator',
			packageDir: 'player',
			packageName: '@novelive/player',
			file: 'packages/player/src/index.ts',
			specifier: '@novelive/creator',
		},
		{
			name: 'player importing the creator contract',
			packageDir: 'player',
			packageName: '@novelive/player',
			file: 'packages/player/src/index.ts',
			specifier: '@novelive/creator/contract',
		},
		{
			name: 'format importing player',
			packageDir: 'format',
			packageName: '@novelive/format',
			file: 'packages/format/src/index.ts',
			specifier: '@novelive/player',
		},
		{
			name: 'format importing creator',
			packageDir: 'format',
			packageName: '@novelive/format',
			file: 'packages/format/src/index.ts',
			specifier: '@novelive/creator',
		},
		{
			name: 'creator importing player',
			packageDir: 'creator',
			packageName: '@novelive/creator',
			file: 'packages/creator/src/entry.ts',
			specifier: '@novelive/player',
		},
		{
			name: 'ui importing bare creator',
			packageDir: 'ui',
			packageName: '@novelive/ui',
			file: 'packages/ui/src/main.ts',
			specifier: '@novelive/creator',
		},
		{
			name: 'ui importing a creator non-contract subpath',
			packageDir: 'ui',
			packageName: '@novelive/ui',
			file: 'packages/ui/src/main.ts',
			specifier: '@novelive/creator/src/entry',
		},
		{
			name: 'ui importing desktop',
			packageDir: 'ui',
			packageName: '@novelive/ui',
			file: 'packages/ui/src/main.ts',
			specifier: '@novelive/desktop',
		},
	]

	for (const testCase of sourceCases) {
		it(`rejects ${testCase.name}`, () => {
			const rootDir = createFixture({
				[`packages/${testCase.packageDir}/package.json`]: packageManifest(
					testCase.packageName,
				),
				[testCase.file]: importFrom(testCase.specifier),
			})

			expectViolations(checkBoundaries({ rootDir }), [
				{
					rule: 'package-dag',
					file: testCase.file,
					line: 1,
					specifier: testCase.specifier,
				},
			])
		})
	}

	for (const dependencyField of [
		'dependencies',
		'devDependencies',
		'peerDependencies',
		'optionalDependencies',
	]) {
		it(`rejects a forbidden player dependency in ${dependencyField}`, () => {
			const file = 'packages/player/package.json'
			const rootDir = createFixture({
				[file]: `{
	"name": "@novelive/player",
	"${dependencyField}": {
		"@novelive/creator": "workspace:*"
	}
}
`,
			})

			expectViolations(checkBoundaries({ rootDir }), [
				{
					rule: 'package-dag',
					file,
					line: 4,
					specifier: '@novelive/creator',
				},
			])
		})
	}

	it('allows ui to depend on and import only the creator contract plus lower packages', () => {
		const rootDir = createFixture({
			'packages/ui/package.json': `{
	"name": "@novelive/ui",
	"dependencies": {
		"@novelive/creator": "workspace:*"
	}
}
`,
			'packages/ui/src/main.ts': `import type { CreatorContract } from '@novelive/creator/contract'
import { Player } from '@novelive/player'
import { workSchema } from '@novelive/format'
`,
		})

		expectClean(checkBoundaries({ rootDir }))
	})
})

describe('desktop creator exports', () => {
	const file = 'apps/desktop/src/main/index.ts'
	const manifest = {
		'apps/desktop/package.json': packageManifest('@novelive/desktop'),
		'packages/creator/package.json': JSON.stringify({
			name: '@novelive/creator',
			exports: {
				'./contract': './src/contract/index.ts',
				'./host-runtime/cache': './src/host-runtime/cache.ts',
				'./share/project': './src/share/project.ts',
			},
		}),
	}
	it('rejects unexported creator entry points including an unlisted sibling of a public module', () => {
		const rootDir = createFixture({
			...manifest,
			[file]: `import '@novelive/creator'
export { share } from '@novelive/creator/share/installed'
const load = () => import('@novelive/creator/src/entry')
type Internal = import('@novelive/creator/contract/refs').Ref`,
		})
		expectViolations(
			checkBoundaries({ rootDir }),
			[
				'@novelive/creator',
				'@novelive/creator/share/installed',
				'@novelive/creator/src/entry',
				'@novelive/creator/contract/refs',
			].map((specifier, index) => ({
				rule: 'package-dag',
				file,
				line: index + 1,
				specifier,
			})),
		)
	})
	it('uses the creator manifest rather than a separate list of paths', () => {
		const rootDir = createFixture({
			...manifest,
			[file]: `import '@novelive/creator/contract'
import '@novelive/creator/host-runtime/cache'
import '@novelive/creator/share/project'`,
		})
		expectClean(checkBoundaries({ rootDir }))
	})
})

describe('creator-unmapped-layer', () => {
	it('rejects an unmapped top-level directory in packages/creator/src', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/mystery-dir/index.ts': '',
		})

		expectViolations(checkBoundaries({ rootDir }), [
			{
				rule: 'creator-unmapped-layer',
				file: 'packages/creator/src/mystery-dir',
				line: 1,
			},
		])
	})

	it('rejects an unmapped root source file in packages/creator/src', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/orphan.ts': 'export const x = 1\n',
		})

		expectViolations(checkBoundaries({ rootDir }), [
			{
				rule: 'creator-unmapped-layer',
				file: 'packages/creator/src/orphan.ts',
				line: 1,
			},
		])
	})

	it('requires a layer even for an empty feature entry point', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/unmapped-feature/index.ts': '',
		})
		expectViolations(checkBoundaries({ rootDir }), [
			{
				rule: 'creator-unmapped-layer',
				file: 'packages/creator/src/unmapped-feature',
				line: 1,
			},
		])
	})

	it('does not let a src/entry/ directory inherit entry.ts root-file mapping', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/entry/index.ts': 'export const r = 1\n',
		})

		expectViolations(checkBoundaries({ rootDir }), [
			{
				rule: 'creator-unmapped-layer',
				file: 'packages/creator/src/entry',
				line: 1,
			},
		])
	})

	it('does not let a src/config.ts root file inherit config/ directory mapping', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/config.ts': 'export const c = 1\n',
		})

		expectViolations(checkBoundaries({ rootDir }), [
			{
				rule: 'creator-unmapped-layer',
				file: 'packages/creator/src/config.ts',
				line: 1,
			},
		])
	})

	it('rejects a src/coverage/ directory inside packages/creator/src while ignoring package-root coverage/', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/coverage/report.js': 'export const ignored = 1\n',
			'packages/creator/src/coverage/index.ts': 'export const x = 1\n',
		})

		expectViolations(checkBoundaries({ rootDir }), [
			{
				rule: 'creator-unmapped-layer',
				file: 'packages/creator/src/coverage',
				line: 1,
			},
		])
	})

	it('rejects an unmapped root .d.ts file in packages/creator/src and enforces max-file-lines on it', () => {
		const oversizedDts = `${'export type T = string\n'.repeat(1501)}`
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/unmapped.d.ts': oversizedDts,
		})

		const result = checkBoundaries({ rootDir })
		expect(result.ok).toBe(false)
		expect(result.violations).toEqual([
			expect.objectContaining({
				rule: 'creator-unmapped-layer',
				file: 'packages/creator/src/unmapped.d.ts',
				line: 1,
			}),
			expect.objectContaining({
				rule: 'max-file-lines',
				line: 1501,
				file: 'packages/creator/src/unmapped.d.ts',
				lines: 1501,
				limit: 1500,
			}),
		])
	})

	it('scans src/dist, src/out, and src/.turbo for unmapped layers and max-file-lines while ignoring package-root build dirs', () => {
		const oversizedSource = `${'export const line = 1\n'.repeat(1501)}`
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/dist/ignored.js': oversizedSource,
			'packages/creator/out/ignored.js': oversizedSource,
			'packages/creator/.turbo/ignored.js': oversizedSource,
			'packages/creator/src/dist/index.ts': oversizedSource,
			'packages/creator/src/out/index.ts': 'export const outVal = 1\n',
			'packages/creator/src/.turbo/index.ts': 'export const turboVal = 1\n',
		})

		const result = checkBoundaries({ rootDir })
		expect(result.ok).toBe(false)
		expect(result.violations).toEqual([
			expect.objectContaining({
				rule: 'creator-unmapped-layer',
				file: 'packages/creator/src/.turbo',
				line: 1,
			}),
			expect.objectContaining({
				rule: 'creator-unmapped-layer',
				file: 'packages/creator/src/dist',
				line: 1,
			}),
			expect.objectContaining({
				rule: 'creator-unmapped-layer',
				file: 'packages/creator/src/out',
				line: 1,
			}),
			expect.objectContaining({
				rule: 'max-file-lines',
				line: 1501,
				file: 'packages/creator/src/dist/index.ts',
				lines: 1501,
				limit: 1500,
			}),
		])
	})
})

describe('creator-contract-isolation', () => {
	const forbiddenContractCases: Array<{
		name: string
		specifier: string
		targetFiles?: Record<string, string>
	}> = [
		{ name: 'contract importing app', specifier: '../app' },
		{ name: 'contract importing agent-runtime', specifier: '../agent-runtime' },
		{ name: 'contract importing crew', specifier: '../crew' },
		{ name: 'contract importing domain', specifier: '../domain' },
		{ name: 'contract importing infra', specifier: '../infra/import' },
		{
			name: 'contract importing config (infra)',
			specifier: '../config',
			targetFiles: { 'packages/creator/src/config/index.ts': '' },
		},
		{
			name: 'contract importing usage (domain)',
			specifier: '../usage',
			targetFiles: { 'packages/creator/src/usage/index.ts': '' },
		},
		{
			name: 'contract self-importing @novelive/creator',
			specifier: '@novelive/creator/share/installed',
		},
		{ name: 'contract importing node:fs', specifier: 'node:fs' },
		{ name: 'contract importing openai', specifier: 'openai' },
		{
			name: 'contract importing outside src/ within packages/creator',
			specifier: '../../helper.ts',
			targetFiles: { 'packages/creator/helper.ts': 'export const value = 1\n' },
		},
	]

	for (const testCase of forbiddenContractCases) {
		it(`rejects ${testCase.name}`, () => {
			const file = 'packages/creator/src/contract/index.ts'
			const rootDir = createFixture({
				...creatorSkeleton,
				...testCase.targetFiles,
				[file]: importFrom(testCase.specifier),
			})

			expectViolations(checkBoundaries({ rootDir }), [
				{
					rule: 'creator-contract-isolation',
					file,
					line: 1,
					specifier: testCase.specifier,
				},
			])
		})
	}

	it('allows contract to import its own shards, @novelive/format, and @earendil-works/pi-schema', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/contract/shared.ts': `import { str } from '@earendil-works/pi-schema'
import { workSchema } from '@novelive/format'
import type { Character } from '@novelive/format/model'
export const id = str()
export type { Character }
export { workSchema }
`,
			'packages/creator/src/contract/index.ts': `import { id } from './shared'
export { id }
`,
		})

		expectClean(checkBoundaries({ rootDir }))
	})
})

describe('creator-layer-dag', () => {
	const reverseLayerCases: Array<{
		name: string
		file: string
		specifier: string
		targetFiles?: Record<string, string>
	}> = [
		{
			name: 'infra importing domain',
			file: 'packages/creator/src/infra/config/index.ts',
			specifier: '../../domain',
		},
		{
			name: 'config (infra) importing usage (domain)',
			file: 'packages/creator/src/config/resolve.ts',
			specifier: '../usage',
			targetFiles: { 'packages/creator/src/usage/index.ts': '' },
		},
		{
			name: 'config (infra) importing app',
			file: 'packages/creator/src/config/resolve.ts',
			specifier: '../app',
		},
		{
			name: 'domain importing agent-runtime',
			file: 'packages/creator/src/domain/project/index.ts',
			specifier: '../../agent-runtime',
		},
		{
			name: 'domain importing crew',
			file: 'packages/creator/src/project/series/crew-seed.ts',
			specifier: '../../crew',
		},
		{
			name: 'domain importing app',
			file: 'packages/creator/src/domain/source/backfill.ts',
			specifier: '../../import',
			targetFiles: { 'packages/creator/src/import/index.ts': '' },
		},
		{
			name: 'agent-runtime importing crew',
			file: 'packages/creator/src/agent-runtime/runtime.ts',
			specifier: '../crew',
		},
		{
			name: 'crew importing app',
			file: 'packages/creator/src/crew/tools/source.ts',
			specifier: '../../app',
		},
		{
			name: 'a layered module importing non-existent unmapped synthesis',
			file: 'packages/creator/src/domain/bible/index.ts',
			specifier: '../../synthesis/patch/read',
		},
		{
			name: 'creator src file importing outside packages/creator/src/ within packages/creator',
			file: 'packages/creator/src/app/runtime.ts',
			specifier: '../../helper.ts',
			targetFiles: { 'packages/creator/helper.ts': 'export const value = 1\n' },
		},
	]

	for (const testCase of reverseLayerCases) {
		it(`rejects ${testCase.name}`, () => {
			const rootDir = createFixture({
				...creatorSkeleton,
				...testCase.targetFiles,
				[testCase.file]: importFrom(testCase.specifier),
			})

			expectViolations(checkBoundaries({ rootDir }), [
				{
					rule: 'creator-layer-dag',
					file: testCase.file,
					line: 1,
					specifier: testCase.specifier,
				},
			])
		})
	}

	const selfPackageCases: Array<{
		name: string
		file: string
		specifier: string
	}> = [
		{
			name: 'infra self-importing @novelive/creator/share/installed',
			file: 'packages/creator/src/infra/config/index.ts',
			specifier: '@novelive/creator/share/installed',
		},
		{
			name: 'infra self-importing @novelive/creator/contract',
			file: 'packages/creator/src/infra/config/index.ts',
			specifier: '@novelive/creator/contract',
		},
		{
			name: 'infra self-importing bare @novelive/creator',
			file: 'packages/creator/src/infra/config/index.ts',
			specifier: '@novelive/creator',
		},
		{
			name: 'domain self-importing @novelive/creator/host-runtime/cache',
			file: 'packages/creator/src/domain/project/index.ts',
			specifier: '@novelive/creator/host-runtime/cache',
		},
	]

	for (const testCase of selfPackageCases) {
		it(`rejects ${testCase.name}`, () => {
			const rootDir = createFixture({
				...creatorSkeleton,
				[testCase.file]: importFrom(testCase.specifier),
			})

			expectViolations(checkBoundaries({ rootDir }), [
				{
					rule: 'creator-layer-dag',
					file: testCase.file,
					line: 1,
					specifier: testCase.specifier,
				},
			])
		})
	}

	it('allows valid downward layer imports across canonical and mapped directories', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/fs-error.ts':
				'export const isFsError = () => false\n',
			'packages/creator/src/config/index.ts': importFrom('../fs-error'),
			'packages/creator/src/domain/project/index.ts': `import { cfg } from '../../infra/config'
import { c2 } from '../../config'
export { cfg, c2 }
`,
			'packages/creator/src/share/index.ts': importFrom('../domain/project'),
			'packages/creator/src/agent-runtime/runtime.ts':
				importFrom('../domain/project'),
			'packages/creator/src/crew/index.ts': `import { rt } from '../agent-runtime'
import { share } from '../share'
export { rt, share }
`,
			'packages/creator/src/app/runtime.ts': `import { crew } from '../crew'
import { contract } from '../contract'
export { crew, contract }
`,
		})

		expectClean(checkBoundaries({ rootDir }))
	})

	it('allows every creator layer to import the contract leaf and its shards', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/contract/config-schema.ts':
				'export const configSchema = 1\n',
			'packages/creator/src/config/index.ts': importFrom(
				'../contract/config-schema',
			),
			'packages/creator/src/domain/project/index.ts':
				importFrom('../../contract'),
			'packages/creator/src/agent-runtime/runtime.ts':
				importFrom('../contract'),
			'packages/creator/src/crew/index.ts': importFrom('../contract'),
			'packages/creator/src/app/runtime.ts': importFrom('../contract'),
		})

		expectClean(checkBoundaries({ rootDir }))
	})
})

describe('creator-subdomain-index', () => {
	const deepImportCases: Array<{
		name: string
		file: string
		specifier: string
	}> = [
		{
			name: 'domain bible importing project internals',
			file: 'packages/creator/src/domain/bible/read.ts',
			specifier: '../project/database',
		},
		{
			name: 'crew tools importing agent-runtime internals',
			file: 'packages/creator/src/crew/tools/source.ts',
			specifier: '../../agent-runtime/session-store',
		},
		{
			name: 'app importing project internals',
			file: 'packages/creator/src/app/runtime.ts',
			specifier: '../domain/project/database',
		},
		{
			name: 'app runtime importing app/handlers internals',
			file: 'packages/creator/src/app/runtime.ts',
			specifier: './handlers/work',
		},
		{
			name: 'entry importing config internals',
			file: 'packages/creator/src/entry.ts',
			specifier: './config/store',
		},
		{
			name: 'entry importing models internals',
			file: 'packages/creator/src/entry.ts',
			specifier: './models/text',
		},
		{
			name: 'entry importing usage internals',
			file: 'packages/creator/src/entry.ts',
			specifier: './usage/spend',
		},
		{
			name: 'entry importing replay internals',
			file: 'packages/creator/src/entry.ts',
			specifier: './replay/fetch',
		},
		{
			name: 'entry importing domain/source internals',
			file: 'packages/creator/src/entry.ts',
			specifier: './domain/source/store',
		},
		{
			name: 'entry importing share internals',
			file: 'packages/creator/src/entry.ts',
			specifier: './share/installed',
		},
		{
			name: 'entry importing bible internals',
			file: 'packages/creator/src/entry.ts',
			specifier: './bible/editing/patch',
		},
		{
			name: 'entry importing events internals',
			file: 'packages/creator/src/entry.ts',
			specifier: './events/replay',
		},
		{
			name: 'share importing project internals',
			file: 'packages/creator/src/share/project.ts',
			specifier: '../project/binding',
		},
		{
			name: 'domain importing infra/import parser docx internals',
			file: 'packages/creator/src/domain/project/index.ts',
			specifier: '../../infra/import/parsers/docx',
		},
		{
			name: 'domain importing infra/import parser epub internals',
			file: 'packages/creator/src/domain/project/index.ts',
			specifier: '../../infra/import/parsers/epub',
		},
		{
			name: 'domain importing infra/import parser txt encoding internals',
			file: 'packages/creator/src/domain/project/index.ts',
			specifier: '../../infra/import/parsers/txt/encoding',
		},
	]

	for (const testCase of deepImportCases) {
		it(`rejects ${testCase.name}`, () => {
			const rootDir = createFixture({
				...creatorSkeleton,
				[testCase.file]: importFrom(testCase.specifier),
			})

			expectViolations(checkBoundaries({ rootDir }), [
				{
					rule: 'creator-subdomain-index',
					file: testCase.file,
					line: 1,
					specifier: testCase.specifier,
				},
			])
		})
	}

	it('allows subdomain barrels and same-subdomain internal imports', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/domain/bible/read.ts': `import { project } from '../project'
import { projectIndex } from '../project/index'
import { helper } from './helpers'
export { project, projectIndex, helper }
`,
			'packages/creator/src/domain/bible/helpers.ts': '',
			'packages/creator/src/crew/tools/source.ts': importFrom(
				'../../agent-runtime',
			),
		})

		expectClean(checkBoundaries({ rootDir }))
	})

	it('allows barrel imports for organized modules, infra/import/parsers, and root files', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/fs-error.ts': '',
			'packages/creator/src/config/index.ts': '',
			'packages/creator/src/config/resolve.ts': importFrom('./catalog'),
			'packages/creator/src/config/catalog.ts': '',
			'packages/creator/src/models/index.ts': '',
			'packages/creator/src/usage/index.ts': '',
			'packages/creator/src/replay/index.ts': '',
			'packages/creator/src/domain/source/index.ts': '',
			'packages/creator/src/share/index.ts': '',
			'packages/creator/src/infra/import/index.ts': '',
			'packages/creator/src/infra/import/parsers/index.ts': '',
			'packages/creator/src/infra/import/parsers/epub/index.ts':
				importFrom('./xml'),
			'packages/creator/src/infra/import/parsers/epub/xml.ts': '',
			'packages/creator/src/domain/project/index.ts':
				importFrom('../../infra/import'),
			'packages/creator/src/entry.ts': `import { isFsError } from './fs-error'
import { config } from './config'
import { models } from './models'
import { usage } from './usage'
import { replay } from './replay'
import { sourceIndex } from './domain/source'
import { share } from './share'
import { imp } from './infra/import'
import { parsers } from './infra/import/parsers'
export { isFsError, config, models, usage, replay, sourceIndex, share, imp, parsers }
`,
		})

		expectClean(checkBoundaries({ rootDir }))
	})

	it('enforces nested agent-runtime/* subdomain barrels while keeping flat agent-runtime/*.ts imports allowed', () => {
		const badRoot = createFixture({
			...creatorSkeleton,
			'packages/creator/src/agent-runtime/core/index.ts': importFrom(
				'../session/secret.ts',
			),
			'packages/creator/src/agent-runtime/session/secret.ts':
				'export const value = 1\n',
		})

		expectViolations(checkBoundaries({ rootDir: badRoot }), [
			{
				rule: 'creator-subdomain-index',
				file: 'packages/creator/src/agent-runtime/core/index.ts',
				line: 1,
				specifier: '../session/secret.ts',
			},
		])

		const externalSubdirRoot = createFixture({
			...creatorSkeleton,
			'packages/creator/src/agent-runtime/core/index.ts':
				'export const value = 1\n',
			'packages/creator/src/crew/tools/source.ts': importFrom(
				'../../agent-runtime/core',
			),
		})

		expectViolations(checkBoundaries({ rootDir: externalSubdirRoot }), [
			{
				rule: 'creator-subdomain-index',
				file: 'packages/creator/src/crew/tools/source.ts',
				line: 1,
				specifier: '../../agent-runtime/core',
			},
		])

		const okRoot = createFixture({
			...creatorSkeleton,
			'packages/creator/src/agent-runtime/errors.ts': 'export const err = 1\n',
			'packages/creator/src/agent-runtime/runtime.ts': `import { err } from './errors'
import { session } from './session'
export { err, session }
`,
			'packages/creator/src/agent-runtime/core/helper.ts':
				'export const h = 1\n',
			'packages/creator/src/agent-runtime/core/index.ts': `import { h } from './helper'
import { session } from '../session'
import { err } from '../errors'
export { h, session, err }
`,
			'packages/creator/src/agent-runtime/session/index.ts':
				'export const session = 1\n',
		})

		expectClean(checkBoundaries({ rootDir: okRoot }))
	})
})

describe('SCC dependency cycles (creator-cycle and ui-cycle)', () => {
	it('detects static runtime cycles in creator', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/config/a.ts': importFrom('./b'),
			'packages/creator/src/config/b.ts': importFrom('./a'),
		})

		const result = checkBoundaries({ rootDir })
		expect(result.ok).toBe(false)
		expectViolations(result, [
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/b.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/a.ts',
				line: 1,
				specifier: './b',
			},
		])
	})

	it('detects dynamic import() cycles in creator', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/config/a.ts':
				"export const load = () => import('./b')\n",
			'packages/creator/src/config/b.ts': importFrom('./a'),
		})

		const result = checkBoundaries({ rootDir })
		expect(result.ok).toBe(false)
		expectViolations(result, [
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/b.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/a.ts',
				line: 1,
				specifier: './b',
			},
		])
	})

	it('detects pure type-only cycles (import type and ImportTypeNode) in creator', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/contract/a.ts': "export type A = import('./b').B\n",
			'packages/creator/src/contract/b.ts':
				"import type { A } from './a'\nexport type B = { a: A }\n",
		})

		const result = checkBoundaries({ rootDir })
		expect(result.ok).toBe(false)
		expectViolations(result, [
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/b.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/a.ts',
				line: 1,
				specifier: './b',
			},
		])
	})

	it('reports overlapping static, dynamic, and all-edge cycles independently without masking', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			// Static SCC: {a, b} (a -> b, b -> a)
			// Dynamic combined-runtime SCC: {a, b, c} (adds b --dynamic--> c, c --static--> a)
			// All-edge mixed SCC: {a, b, c, d} (adds c --type--> d, d --static--> a)
			'packages/creator/src/config/a.ts':
				"import { b } from './b'\nexport const a = b\n",
			'packages/creator/src/config/b.ts': `import { a } from './a'
export const b = a
export const loadC = () => import('./c')
`,
			'packages/creator/src/config/c.ts': `import { a } from './a'
import type { D } from './d'
export type C = D
export const c = a
`,
			'packages/creator/src/config/d.ts': `import { a } from './a'
export type D = { a: typeof a }
`,
		})

		const result = checkBoundaries({ rootDir })
		expect(result.ok).toBe(false)
		expectViolations(result, [
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/d.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/c.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/c.ts',
				line: 2,
				specifier: './d',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/b.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/b.ts',
				line: 3,
				specifier: './c',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/a.ts',
				line: 1,
				specifier: './b',
			},
		])
	})

	it('reports every edge including a type self-loop inside an existing cyclic file', () => {
		const baseFiles: Record<string, string> = {
			...creatorSkeleton,
			'packages/creator/src/contract/a.ts':
				"import type { B } from './b'\nexport type A = { b: B }\n",
			'packages/creator/src/contract/b.ts':
				"import type { A } from './a'\nexport type B = { a: A }\n",
		}
		const before = checkBoundaries({ rootDir: createFixture(baseFiles) })
		expectViolations(before, [
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/b.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/a.ts',
				line: 1,
				specifier: './b',
			},
		])

		const withSelfLoop = createFixture({
			...baseFiles,
			'packages/creator/src/contract/a.ts': `import type { B } from './b'
import type { A as SelfA } from './a'
export type A = { b: B; self?: SelfA }
`,
		})

		const after = checkBoundaries({ rootDir: withSelfLoop })
		expect(after.ok).toBe(false)
		expectViolations(after, [
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/b.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/a.ts',
				line: 1,
				specifier: './b',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/a.ts',
				line: 2,
				specifier: './a',
			},
		])
	})

	it('fails both before and after splitting an SCC and reports only its cyclic edges', () => {
		// 1 SCC of 4 files: a <-> b (2 edges), c <-> d (2 edges), plus b -> c and d -> a (2 bridge edges) = 6 cyclic edges.
		const mergedFiles: Record<string, string> = {
			...creatorSkeleton,
			'packages/creator/src/contract/a.ts':
				"import type { B } from './b'\nexport type A = { b: B }\n",
			'packages/creator/src/contract/b.ts':
				"import type { A } from './a'\nimport type { C } from './c'\nexport type B = { a: A; c: C }\n",
			'packages/creator/src/contract/c.ts':
				"import type { D } from './d'\nexport type C = { d: D }\n",
			'packages/creator/src/contract/d.ts':
				"import type { C } from './c'\nimport type { A } from './a'\nexport type D = { c: C; a: A }\n",
		}
		const merged = checkBoundaries({ rootDir: createFixture(mergedFiles) })
		expectViolations(merged, [
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/d.ts',
				line: 1,
				specifier: './c',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/d.ts',
				line: 2,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/c.ts',
				line: 1,
				specifier: './d',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/b.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/b.ts',
				line: 2,
				specifier: './c',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/a.ts',
				line: 1,
				specifier: './b',
			},
		])

		// Remove d -> a: splits into TWO SCCs {a, b} and {c, d} (SCC cardinality increases 1 -> 2),
		// while cyclic edges strictly drop 6 -> 4 (both b -> c and d -> a are no longer cyclic)!
		const splitRoot = createFixture({
			...mergedFiles,
			'packages/creator/src/contract/d.ts':
				"import type { C } from './c'\nexport type D = { c: C }\n",
		})

		const split = checkBoundaries({ rootDir: splitRoot })
		expectViolations(split, [
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/d.ts',
				line: 1,
				specifier: './c',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/c.ts',
				line: 1,
				specifier: './d',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/b.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/contract/a.ts',
				line: 1,
				specifier: './b',
			},
		])
	})

	it('detects mixed value + type-only cycles in ui', () => {
		const rootDir = createFixture({
			...uiSkeleton,
			// Mixed value + type-only cycle (like AppShell <-> CrewPage)
			'packages/ui/src/shell/index.ts': "export { Shell } from './Shell'\n",
			'packages/ui/src/shell/Shell.tsx':
				"import { Crew } from '../features/crew'\nexport const Shell = () => Crew\n",
			'packages/ui/src/features/crew/index.ts':
				"import type { Shell } from '../../shell'\nexport const Crew: typeof Shell = () => null\n",
		})

		const result = checkBoundaries({ rootDir })
		expect(result.ok).toBe(false)
		expectViolations(result, [
			{
				rule: 'ui-layer-dag',
				file: 'packages/ui/src/features/crew/index.ts',
				line: 1,
				specifier: '../../shell',
			},
			{
				rule: 'ui-cycle',
				file: 'packages/ui/src/shell/Shell.tsx',
				line: 1,
				specifier: '../features/crew',
			},
			{
				rule: 'ui-cycle',
				file: 'packages/ui/src/shell/index.ts',
				line: 1,
				specifier: './Shell',
			},
			{
				rule: 'ui-cycle',
				file: 'packages/ui/src/features/crew/index.ts',
				line: 1,
				specifier: '../../shell',
			},
		])
	})

	it('detects runtime cycles in ui', () => {
		const rootDir = createFixture({
			...uiSkeleton,
			'packages/ui/src/features/crew/a.ts': importFrom('./b'),
			'packages/ui/src/features/crew/b.ts': importFrom('./a'),
		})

		const result = checkBoundaries({ rootDir })
		expect(result.ok).toBe(false)
		expectViolations(result, [
			{
				rule: 'ui-cycle',
				file: 'packages/ui/src/features/crew/b.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'ui-cycle',
				file: 'packages/ui/src/features/crew/a.ts',
				line: 1,
				specifier: './b',
			},
		])
	})

	it('allows acyclic diamond dependency graphs without false cycle positives', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/config/leaf.ts': 'export const leaf = 1\n',
			'packages/creator/src/config/left.ts': importFrom('./leaf'),
			'packages/creator/src/config/right.ts': importFrom('./leaf'),
			'packages/creator/src/config/top.ts': `import { value as l } from './left'
import { value as r } from './right'
export { l, r }
`,
		})

		expectClean(checkBoundaries({ rootDir }))
	})

	it('detects import type = require() cycles', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/config/a.ts':
				"import type B = require('./b')\nexport type A = { b?: B.B }\n",
			'packages/creator/src/config/b.ts':
				"import type A = require('./a')\nexport type B = { a?: A.A }\n",
		})

		const result = checkBoundaries({ rootDir })
		expect(result.ok).toBe(false)
		expectViolations(result, [
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/b.ts',
				line: 1,
				specifier: './a',
			},
			{
				rule: 'creator-cycle',
				file: 'packages/creator/src/config/a.ts',
				line: 1,
				specifier: './b',
			},
		])
	})
})

describe('dynamic imports', () => {
	it('reports the actual forbidden layer import, not a separate rule about computed imports', () => {
		const file = 'packages/creator/src/config/loader.ts'
		const rootDir = createFixture({
			...creatorSkeleton,
			[file]: `export const loadA = (dynamicPath: string) => import(dynamicPath)
export const loadB = (name: string) => import(\`./\${name}\`)
export const loadC = () => import('../usage')
`,
			'packages/creator/src/usage/index.ts': '',
		})
		expectViolations(checkBoundaries({ rootDir }), [
			{ rule: 'creator-layer-dag', file, line: 3, specifier: '../usage' },
		])
	})

	it('statically resolves parenthesized string literals and no-substitution template literals in import()', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/config/target.ts': 'export const x = 1\n',
			'packages/creator/src/config/ok.ts': `export const a = () => import(('./target'))
export const b = () => import(\`./target\`)
`,
		})

		expectClean(checkBoundaries({ rootDir }))
	})
})

describe('contract isolation through re-exports', () => {
	it('rejects importing crew through ./reexport.test.ts', () => {
		const file = 'packages/creator/src/contract/index.ts'
		const rootDir = createFixture({
			...creatorSkeleton,
			[file]: "export { crewValue } from './reexport.test.ts'\n",
			'packages/creator/src/contract/reexport.test.ts':
				"export { crewValue } from '../crew'\n",
			'packages/creator/src/crew/index.ts': 'export const crewValue = 1\n',
		})
		expectViolations(checkBoundaries({ rootDir }), [
			{
				rule: 'creator-contract-isolation',
				file: 'packages/creator/src/contract/reexport.test.ts',
				line: 1,
				specifier: '../crew',
			},
		])
	})

	it('rejects importing crew through extensionless ./reexport.test', () => {
		const file = 'packages/creator/src/contract/index.ts'
		const rootDir = createFixture({
			...creatorSkeleton,
			[file]: "export { crewValue } from './reexport.test'\n",
			'packages/creator/src/contract/reexport.test.ts':
				"export { crewValue } from '../crew'\n",
			'packages/creator/src/crew/index.ts': 'export const crewValue = 1\n',
		})
		expectViolations(checkBoundaries({ rootDir }), [
			{
				rule: 'creator-contract-isolation',
				file: 'packages/creator/src/contract/reexport.test.ts',
				line: 1,
				specifier: '../crew',
			},
		])
	})

	it('allows non-test production files whose names merely contain test or spec', () => {
		const rootDir = createFixture({
			...creatorSkeleton,
			'packages/creator/src/config/test-utils.ts': 'export const helper = 1\n',
			'packages/creator/src/config/spec-parser.ts': 'export const parse = 1\n',
			'packages/creator/src/config/test.ts': 'export const run = 1\n',
			'packages/creator/src/config/index.ts': `export { helper } from './test-utils'
export { parse } from './spec-parser'
export { run } from './test'
`,
		})

		expectClean(checkBoundaries({ rootDir }))
	})
})

describe('ui cross-directory isolation', () => {
	const privateImportCases: Array<{
		name: string
		rule: string
		file: string
		specifier: string
	}> = [
		{
			name: 'one feature importing another feature private module',
			rule: 'ui-feature-isolation',
			file: 'packages/ui/src/features/crew/View.tsx',
			specifier: '../editor/internal/state',
		},
		{
			name: 'shell importing a feature private module',
			rule: 'ui-feature-isolation',
			file: 'packages/ui/src/shell/AppShell.tsx',
			specifier: '../features/crew/internal/panel',
		},
		{
			name: 'a feature importing another screen directly',
			rule: 'ui-feature-isolation',
			file: 'packages/ui/src/features/create/Create.tsx',
			specifier: '../welcome/WelcomePage',
		},
		{
			name: 'shell bypassing the welcome feature index',
			rule: 'ui-feature-isolation',
			file: 'packages/ui/src/shell/AppShell.tsx',
			specifier: '../features/welcome/WelcomePage',
		},
		{
			name: 'entry file importing a shell private module',
			rule: 'ui-shell-private-import',
			file: 'packages/ui/src/main.tsx',
			specifier: './shell/AppShell',
		},
		{
			name: 'a feature bypassing the controls group barrel',
			rule: 'ui-kit-private-import',
			file: 'packages/ui/src/features/welcome/WelcomePage.tsx',
			specifier: '../../kit/controls/Button',
		},
		{
			name: 'feature importing a kit private module',
			rule: 'ui-kit-private-import',
			file: 'packages/ui/src/features/crew/View.tsx',
			specifier: '../../kit/Button',
		},
	]

	for (const testCase of privateImportCases) {
		it(`rejects ${testCase.name}`, () => {
			const rootDir = createFixture({
				...uiSkeleton,
				[testCase.file]: importFrom(testCase.specifier),
			})

			const result = checkBoundaries({ rootDir })
			expectViolations(result, [
				{
					rule: testCase.rule,
					file: testCase.file,
					line: 1,
					specifier: testCase.specifier,
				},
			])
		})
	}

	it('reports both ui-layer-dag and ui-shell-private-import when a feature imports a private shell file', () => {
		const file = 'packages/ui/src/features/crew/View.tsx'
		const specifier = '../../shell/AppShell'
		const rootDir = createFixture({
			...uiSkeleton,
			[file]: importFrom(specifier),
		})

		expectViolations(checkBoundaries({ rootDir }), [
			{ rule: 'ui-layer-dag', file, line: 1, specifier },
			{ rule: 'ui-shell-private-import', file, line: 1, specifier },
		])
	})

	it('allows barrel imports and same-directory internal imports for features, shell, and kit', () => {
		const rootDir = createFixture({
			...uiSkeleton,
			'packages/ui/src/kit/index.ts':
				"export { Btn } from './Btn'\nexport { Card } from './content'\n",
			'packages/ui/src/kit/Btn.tsx': 'export const Btn = () => null\n',
			'packages/ui/src/kit/content/index.ts': "export { Card } from './Card'\n",
			'packages/ui/src/kit/content/Card.tsx':
				"import { Btn } from '../Btn'\nexport const Card = () => Btn\n",
			'packages/ui/src/features/welcome/index.ts':
				"export { Welcome } from './Welcome'\n",
			'packages/ui/src/features/welcome/Welcome.tsx':
				"import { Helper } from './Helper'\nimport { Card } from '../../kit'\nexport const Welcome = () => [Helper, Card]\n",
			'packages/ui/src/features/welcome/Helper.tsx':
				'export const Helper = () => null\n',
			'packages/ui/src/features/crew/View.tsx': `import { Editor } from '../editor'
import { Header } from './components/Header'
import { Btn } from '../../kit'
export { Editor, Header, Btn }
`,
			'packages/ui/src/features/crew/components/Header.tsx': '',
			'packages/ui/src/shell/index.ts':
				"export { AppShell } from './AppShell'\n",
			'packages/ui/src/shell/AppShell.tsx': `import { Crew } from '../features/crew'
import { Welcome } from '../features/welcome'
export { Crew, Welcome }
`,
			'packages/ui/src/main.tsx': importFrom('./shell'),
		})

		expectClean(checkBoundaries({ rootDir }))
	})
})

describe('ui-layer-dag', () => {
	const reverseUiLayerCases: Array<{
		name: string
		file: string
		specifier: string
	}> = [
		{
			name: 'styles importing kit public barrel',
			file: 'packages/ui/src/styles/theme.ts',
			specifier: '../kit',
		},
		{
			name: 'styles importing the features public barrel',
			file: 'packages/ui/src/styles/theme.ts',
			specifier: '../features/crew',
		},
		{
			name: 'kit importing features public barrel',
			file: 'packages/ui/src/kit/Btn.tsx',
			specifier: '../features/crew',
		},
		{
			name: 'kit importing the welcome public barrel',
			file: 'packages/ui/src/kit/Btn.tsx',
			specifier: '../features/welcome',
		},
		{
			name: 'kit importing shell public barrel',
			file: 'packages/ui/src/kit/Btn.tsx',
			specifier: '../shell',
		},
		{
			name: 'a nested kit primitive importing features',
			file: 'packages/ui/src/kit/content/Card.tsx',
			specifier: '../../features/crew',
		},
		{
			name: 'styles importing the shell public barrel',
			file: 'packages/ui/src/styles/theme.ts',
			specifier: '../shell',
		},
		{
			name: 'a nested kit primitive importing shell',
			file: 'packages/ui/src/kit/content/Card.tsx',
			specifier: '../../shell',
		},
		{
			name: 'features importing shell public barrel',
			file: 'packages/ui/src/features/crew/View.tsx',
			specifier: '../../shell',
		},
		{
			name: 'the welcome feature importing shell',
			file: 'packages/ui/src/features/welcome/Welcome.tsx',
			specifier: '../../shell',
		},
	]

	for (const testCase of reverseUiLayerCases) {
		it(`rejects ${testCase.name}`, () => {
			const rootDir = createFixture({
				...uiSkeleton,
				'packages/ui/src/kit/index.ts': '',
				'packages/ui/src/features/welcome/index.ts': '',
				'packages/ui/src/shell/index.ts': '',
				[testCase.file]: importFrom(testCase.specifier),
			})

			expectViolations(checkBoundaries({ rootDir }), [
				{
					rule: 'ui-layer-dag',
					file: testCase.file,
					line: 1,
					specifier: testCase.specifier,
				},
			])
		})
	}

	it('allows valid downward UI layer imports (shell -> features -> kit -> styles)', () => {
		const rootDir = createFixture({
			...uiSkeleton,
			'packages/ui/src/styles/tokens.css': ':root {}\n',
			'packages/ui/src/kit/index.ts':
				"import '../styles/tokens.css'\nexport const Btn = 1\n",
			'packages/ui/src/features/crew/index.ts':
				"import { Btn } from '../../kit'\nexport const Crew = Btn\n",
			'packages/ui/src/shell/index.ts':
				"import { Crew } from '../features/crew'\nexport const Shell = Crew\n",
		})

		expectClean(checkBoundaries({ rootDir }))
	})
})

describe('max-file-lines', () => {
	it('allows source and css files at exactly 1500 lines', () => {
		const exactly1500Ts = `${'export const x = 1\n'.repeat(1500)}`
		const exactly1500Css = `${'.a { color: red; }\n'.repeat(1500)}`
		const rootDir = createFixture({
			...creatorSkeleton,
			...uiSkeleton,
			'packages/creator/src/config/ok.ts': exactly1500Ts,
			'packages/ui/src/styles/ok.css': exactly1500Css,
		})

		expectClean(checkBoundaries({ rootDir }))
	})

	it('rejects .ts and .css files exceeding 1500 lines in creator and ui', () => {
		const overTs = `${'export const x = 1\n'.repeat(1501)}`
		const overCss = `${'.a { color: red; }\n'.repeat(1502)}`
		const rootDir = createFixture({
			...creatorSkeleton,
			...uiSkeleton,
			'packages/creator/src/config/huge.ts': overTs,
			'packages/ui/src/features/editor/huge.css': overCss,
		})

		const result = checkBoundaries({ rootDir })
		expect(result.ok).toBe(false)
		expect(result.violations).toEqual([
			expect.objectContaining({
				rule: 'max-file-lines',
				line: 1501,
				file: 'packages/creator/src/config/huge.ts',
				lines: 1501,
				limit: 1500,
			}),
			expect.objectContaining({
				rule: 'max-file-lines',
				line: 1501,
				file: 'packages/ui/src/features/editor/huge.css',
				lines: 1502,
				limit: 1500,
			}),
		])
	})
})

describe('no-raw-json-contract', () => {
	const rawPropertyCases: Array<{
		name: string
		source: string
		line: number
	}> = [
		{
			name: 'rawJson in an interface',
			source: `export interface ContractEvent {
	rawJson: string
}
`,
			line: 2,
		},
		{
			name: 'rawPayload in a type literal',
			source: `export type ContractEvent = {
	rawPayload: string
}
`,
			line: 2,
		},
		{
			name: 'a string-keyed rawJson property',
			source: `export type ContractEvent = {
	'rawJson': string
}
`,
			line: 2,
		},
		{
			name: 'raw_json in an interface',
			source: `export interface ContractEvent {
	raw_json: string
}
`,
			line: 2,
		},
		{
			name: 'raw_payload in an interface',
			source: `export interface ContractEvent {
	raw_payload: string
}
`,
			line: 2,
		},
		{
			name: 'rawJson as a class method',
			source: `export class ContractEvent {
	rawJson(): string {
		return '{}'
	}
}
`,
			line: 2,
		},
		{
			name: 'rawPayload as a constructor parameter property',
			source: `export class ContractEvent {
	constructor(public rawPayload: unknown) {}
}
`,
			line: 2,
		},
	]

	for (const testCase of rawPropertyCases) {
		it(`rejects ${testCase.name}`, () => {
			const file = 'packages/creator/src/contract/events.ts'
			const rootDir = createFixture({
				'packages/creator/package.json': packageManifest('@novelive/creator'),
				[file]: testCase.source,
			})

			expectViolations(checkBoundaries({ rootDir }), [
				{
					rule: 'no-raw-json-contract',
					file,
					line: testCase.line,
				},
			])
		})
	}

	it('rejects raw debug fields in pi-schema contract object literals', () => {
		const file = 'packages/creator/src/contract/events.ts'
		const rootDir = createFixture({
			'packages/creator/package.json': packageManifest('@novelive/creator'),
			[file]: `import { obj, str } from '@earendil-works/pi-schema'
export const contractEvent = obj({
	rawJson: str(),
	rawPayload: str(),
})
`,
		})

		expectViolations(checkBoundaries({ rootDir }), [
			{ rule: 'no-raw-json-contract', file, line: 3 },
			{ rule: 'no-raw-json-contract', file, line: 4 },
		])
	})

	it('allows typed contract DTOs when only comments mention raw debug fields', () => {
		const rootDir = createFixture({
			'packages/creator/package.json': packageManifest('@novelive/creator'),
			'packages/creator/src/contract/events.ts': `// Never expose rawJson or rawPayload here; present typed cards instead.
export interface ContractEvent {
	payloadJson: string
	payload: {
		kind: string
		text: string
	}
}
`,
		})

		expectClean(checkBoundaries({ rootDir }))
	})
})

describe('check-boundaries CLI', () => {
	it('exits non-zero and prints rule, file, line, and specifier for an invalid root', () => {
		const rootDir = createFixture({
			'packages/creator/package.json': packageManifest('@novelive/creator'),
			'packages/creator/src/share/installed.ts': importFrom(
				'../../../player/src/contract/playback',
			),
		})

		const cli = spawnSync(process.execPath, [scriptPath, '--root', rootDir], {
			encoding: 'utf8',
		})

		expect(cli.error).toBeUndefined()
		expect(cli.status).toBe(1)
		expect(cli.stderr).toContain(
			'[no-cross-package-relative] packages/creator/src/share/installed.ts:1',
		)
		expect(cli.stderr).toContain('../../../player/src/contract/playback')
	})

	it('exits zero without diagnostics for a valid root passed with --root=', () => {
		const rootDir = createFixture({
			'packages/creator/package.json': packageManifest('@novelive/creator'),
			'packages/creator/src/app/runtime.ts': importFrom('../contract/playback'),
			'packages/creator/src/contract/playback.ts': '',
		})

		const cli = spawnSync(process.execPath, [scriptPath, `--root=${rootDir}`], {
			encoding: 'utf8',
		})

		expect(cli.error).toBeUndefined()
		expect(cli.status).toBe(0)
		expect(cli.stderr).toBe('')
		expect(cli.stdout).toBe('')
	})
})

describe('real repository', () => {
	it('fails for any production boundary violation, without allowances', () => {
		const result = checkBoundaries({ rootDir: repoRoot })
		expect(result.ok).toBe(true)
		expect(result.violations).toEqual([])
	})
})
