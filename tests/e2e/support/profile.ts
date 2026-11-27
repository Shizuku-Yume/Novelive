import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Marks the first-run guide as seen so the app opens on the library. */
export function skipOnboarding(profile: string) {
	mkdirSync(profile, { recursive: true })
	writeFileSync(join(profile, 'onboarding-done'), '')
}
