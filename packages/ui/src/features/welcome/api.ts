import type { ConfigUpdate } from '@novelive/creator/contract'

export type WelcomePath = 'create' | 'play'
const welcomePath = 'novelive.welcome-path'
export const isPlayOnly = () => localStorage.getItem(welcomePath) === 'play'

export async function completeOnboarding(
	language: NonNullable<ConfigUpdate['language']>,
	path: WelcomePath,
) {
	const saved = await window.novelive.call('config.update', {
		language,
		purpose: path,
	}).promise
	await window.novelive.host.onboarding?.done()
	localStorage.setItem(welcomePath, path)
	return saved
}
