import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CommandInput, CrewAlertEvent } from '@novelive/creator/contract'
import { isFsError } from '../fs-error'

type Preferences = NonNullable<CommandInput<'config.update'>['notifications']>
const key = {
	confirm: 'confirm',
	attention: 'attention',
	chapter_ready: 'chapterReady',
	work_done: 'workDone',
} as const
export function notificationPolicy(
	kind: CrewAlertEvent['payload']['kind'],
	preferences: Preferences,
) {
	return {
		enabled: preferences[key[kind]] !== false,
		silent: preferences.sound === false,
	}
}

export function readNotificationPreferences(dataDir: string): Preferences {
	try {
		const { notifications } = JSON.parse(
			readFileSync(join(dataDir, 'config.json'), 'utf8'),
		)
		return notifications ?? {}
	} catch (error) {
		if (isFsError(error, 'ENOENT')) return {}
		throw error
	}
}
