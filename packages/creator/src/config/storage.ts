import { randomUUID } from 'node:crypto'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import type { Config } from '../contract/config-schema'
import { isFsError, whenFree } from '../fs-error'
import { type ConfigCipher, isDecryptError } from './cipher'
import { fileContainsLegacySecrets, mapKeys, migrateKeys } from './secrets'

async function backupEntries(userData: string): Promise<string[]> {
	try {
		return (await readdir(userData)).filter((entry) =>
			entry.startsWith('config.json.bak-'),
		)
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return []
		throw error
	}
}

export async function backupsContainLegacySecrets(
	userData: string,
): Promise<boolean> {
	for (const entry of await backupEntries(userData)) {
		try {
			if (
				fileContainsLegacySecrets(await readFile(join(userData, entry), 'utf8'))
			)
				return true
		} catch (error) {
			if (!isFsError(error, 'ENOENT')) throw error
		}
	}
	return false
}

export async function migrateBackups(
	userData: string,
	cipher: ConfigCipher,
	validate: (input: unknown) => input is Config,
): Promise<void> {
	for (const entry of await backupEntries(userData)) {
		const backupPath = join(userData, entry)
		let content: string
		try {
			content = await readFile(backupPath, 'utf8')
		} catch (error) {
			if (isFsError(error, 'ENOENT')) continue
			throw error
		}
		if (!fileContainsLegacySecrets(content)) continue
		let backup: unknown
		try {
			backup = JSON.parse(content)
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error
			backup = undefined
		}
		let migrated: string | undefined
		if (validate(backup)) {
			try {
				migrated = `${JSON.stringify(migrateKeys(backup, cipher, ''), null, 2)}\n`
			} catch (error) {
				if (!isDecryptError(error)) throw error
				migrated = undefined
			}
		}
		migrated ??= `${JSON.stringify({
			redacted:
				'unrecoverable legacy config backup redacted during secret migration',
		})}\n`
		const temporary = `${backupPath}.tmp-${randomUUID()}`
		try {
			await writeFile(temporary, migrated, {
				flag: 'wx',
				mode: 0o600,
				flush: true,
			})
			await rename(temporary, backupPath)
		} finally {
			await rm(temporary, { force: true })
		}
	}
}

export async function writeConfigFile(
	userData: string,
	path: string,
	config: Config,
	cipher: ConfigCipher,
	options?: { signal?: AbortSignal; onCommit?: () => void },
): Promise<void> {
	const { signal, onCommit } = options ?? {}
	signal?.throwIfAborted()
	const temporary = `${path}.tmp-${randomUUID()}`
	const previous = onCommit
		? await readFile(path).catch((error: unknown) => {
				if (!isFsError(error, 'ENOENT')) throw error
			})
		: undefined
	await mkdir(userData, { recursive: true })
	signal?.throwIfAborted()
	try {
		const json = JSON.stringify(
			mapKeys(config, (apiKey) => (apiKey ? cipher.seal(apiKey) : '')),
			null,
			2,
		)
		await writeFile(temporary, `${json}\n`, {
			flag: 'wx',
			mode: 0o600,
			flush: true,
			signal,
		})
		signal?.throwIfAborted()
		if (!signal && !onCommit) {
			await whenFree(() => rename(temporary, path))
			return
		}
		// Stop cannot interleave publishing the file and recording its undo.
		renameSync(temporary, path)
		try {
			onCommit?.()
		} catch (error) {
			if (previous === undefined) rmSync(path, { force: true })
			else {
				writeFileSync(temporary, previous, {
					flag: 'wx',
					mode: 0o600,
					flush: true,
				})
				renameSync(temporary, path)
			}
			throw error
		}
	} catch (error) {
		await rm(temporary, { force: true })
		throw error
	}
}

/**
 * Preserves the exact bytes of the broken config next to it before reset
 * overwrites the file. Written from the captured buffer rather than copied off
 * disk so the backup is the byte-for-byte original even when the live file has
 * already been rewritten by the legacy migration.
 */
export async function backUpBrokenConfig(
	path: string,
	original: Buffer,
): Promise<void> {
	for (let timestamp = Date.now(); ; timestamp++) {
		const backupPath = `${path}.bak-${timestamp}`
		try {
			await writeFile(backupPath, original, {
				flag: 'wx',
				mode: 0o600,
				flush: true,
			})
			return
		} catch (error) {
			if (!isFsError(error, 'EEXIST')) throw error
		}
	}
}
