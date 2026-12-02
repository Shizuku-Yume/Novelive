/**
 * Read-only loading of the paid relay credentials from the maintainer's
 * `.env.local`. Nothing here ever writes, logs, or persists the secret
 * values: they flow from the file into the in-memory config store of the
 * eval-run data directory (which is itself a temp directory), and the data
 * directory is the only place the encrypted config.json lands — never the
 * repository, never stdout.
 */
import { readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isFsError } from '../../../packages/creator/src/fs-error'

export type RelayCredentials = {
	/** Root relay origin without any path suffix, e.g. `https://relay.example`. */
	baseUrl: string
	apiKey: string
}

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const ENV_FILE =
	process.env.NL_EVAL_ENV_FILE ?? resolve(REPO_ROOT, '.env.local')

function parseEnvLine(line: string): [string, string] | null {
	const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
	if (!match) return null
	let value = match[2].trim()
	if (
		(value.startsWith('"') && value.endsWith('"')) ||
		(value.startsWith("'") && value.endsWith("'"))
	)
		value = value.slice(1, -1)
	return [match[1], value]
}

/**
 * Normalizes a relay base URL to the bare root origin: strips trailing
 * slashes and a single trailing `/v1`. anthropic-messages connections use
 * the root as-is; OpenAI-format connections append `/v1` themselves. Shared
 * by the driver and compare.ts so every consumer derives endpoints the same
 * way.
 */
export function relayRootBaseUrl(baseUrl: string): string {
	return baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
}

/**
 * Loads `NL_IMAGE_BASE_URL` / `NL_IMAGE_API_KEY` from the relay env file.
 * The base URL is normalized to the bare root origin: anthropic-messages
 * connections use it as-is, OpenAI-format connections append `/v1` (the
 * model config writer performs that suffixing per format).
 */
export async function loadRelayCredentials(
	envFile: string = ENV_FILE,
): Promise<RelayCredentials> {
	let content: string
	try {
		content = await readFile(envFile, 'utf8')
	} catch (error) {
		const detail = isFsError(error) ? String(error.code) : String(error)
		throw new Error(
			`Relay credentials are required for eval runs: cannot read ${envFile} (${detail}). ` +
				'Eval is the only sanctioned way to call paid models; without the file there is nothing to drive.',
		)
	}
	const values = new Map<string, string>()
	for (const line of content.split('\n')) {
		const parsed = parseEnvLine(line)
		if (parsed) values.set(parsed[0], parsed[1])
	}
	const baseUrl = values.get('NL_IMAGE_BASE_URL')?.trim()
	const apiKey = values.get('NL_IMAGE_API_KEY')?.trim()
	if (!baseUrl || !apiKey)
		throw new Error(
			`${envFile} must define NL_IMAGE_BASE_URL and NL_IMAGE_API_KEY for eval runs.`,
		)
	if (!/^https?:\/\//.test(baseUrl))
		throw new Error(
			`${envFile} NL_IMAGE_BASE_URL must be an absolute HTTP(S) URL.`,
		)
	// The file documents the root origin; each consumer adds the suffix its
	// format needs.
	return { baseUrl: relayRootBaseUrl(baseUrl), apiKey }
}
