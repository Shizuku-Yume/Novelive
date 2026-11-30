/**
 * Resolution and verification of eval sample books against
 * `tools/eval/samples.json`. Sample ids on the CLI are looked up here; the
 * sha256 is verified before import so a corrupted or swapped testbook fails
 * before any paid call happens.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { isFsError } from '../../../packages/creator/src/fs-error'
import type { SampleDefinition } from '../types'

const SAMPLES_FILE = new URL('../samples.json', import.meta.url)

function expandHome(path: string): string {
	if (path === '~') return homedir()
	if (path.startsWith('~/')) return join(homedir(), path.slice(2))
	return path
}

export function resolveSamplePath(path: string): string {
	const expanded = expandHome(path)
	return resolve(expanded)
}

/**
 * Type guard for one sample entry: checks exactly the fields the harness
 * reads, no more.
 */
function isSampleDefinition(entry: unknown): entry is SampleDefinition {
	if (!entry || typeof entry !== 'object') return false
	const record = entry as Record<string, unknown>
	return (
		typeof record.id === 'string' &&
		typeof record.path === 'string' &&
		typeof record.sha256 === 'string' &&
		typeof record.language === 'string' &&
		typeof record.targetLanguage === 'string'
	)
}

export async function loadSamples(
	file: URL | string = SAMPLES_FILE,
): Promise<SampleDefinition[]> {
	const content = await readFile(file, 'utf8')
	const parsed: unknown = JSON.parse(content)
	// samples.json is a bare array of sample definitions. (Earlier drafts
	// wrapped it in `{formatVersion, samples}`; accept that shape too so a
	// stale file never strands a run, but the bare array is canonical.)
	let list: unknown = null
	if (Array.isArray(parsed)) {
		list = parsed
	} else if (parsed && typeof parsed === 'object' && 'samples' in parsed) {
		const wrapped = parsed.samples
		if (Array.isArray(wrapped)) list = wrapped
	}
	if (!Array.isArray(list) || !list.length)
		throw new Error('tools/eval/samples.json lists no samples')
	if (!list.every(isSampleDefinition))
		throw new Error(
			'tools/eval/samples.json: every sample needs id, path, sha256, language and targetLanguage strings',
		)
	return list
}

export async function resolveSamples(
	ids: readonly string[],
	file?: URL | string,
): Promise<SampleDefinition[]> {
	const all = await loadSamples(file)
	const byId = new Map(all.map((sample) => [sample.id, sample]))
	const missing = ids.filter((id) => !byId.has(id))
	if (missing.length)
		throw new Error(
			`Unknown sample id(s): ${missing.join(', ')}. Available: ${all.map((sample) => sample.id).join(', ')}`,
		)
	return ids.map((id) => byId.get(id) as SampleDefinition)
}

export async function verifySampleFile(
	sample: SampleDefinition,
): Promise<string> {
	const path = resolveSamplePath(sample.path)
	let bytes: Buffer
	try {
		bytes = await readFile(path)
	} catch (error) {
		const detail = isFsError(error) ? String(error.code) : String(error)
		throw new Error(`Sample ${sample.id}: cannot read ${path} (${detail})`)
	}
	const digest = createHash('sha256').update(bytes).digest('hex')
	if (digest !== sample.sha256)
		throw new Error(
			`Sample ${sample.id}: sha256 mismatch for ${path} — expected ${sample.sha256}, got ${digest}. Refusing to run paid stages against an unverified source.`,
		)
	return path
}
