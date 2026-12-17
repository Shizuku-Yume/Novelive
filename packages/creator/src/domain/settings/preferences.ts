import { createHash } from 'node:crypto'
import { defaultWorkSettings, type Work } from '@novelive/format/model'
import { dropLegacyWriterSampling } from '../../config'
import type {
	ProductionRole,
	RoleModelBinding,
	WriterSettings,
} from '../../contract/config-schema'
import type { CreationDefaults, RolePreference } from '../../contract/settings'
import {
	type CrewRole,
	type DomainProject,
	DomainProjectError,
} from '../project'

export interface Preferences {
	settingsRevision?: number
	settingOverrides?: CreationDefaults
	memberModelOverrides?: Partial<Record<ProductionRole, RoleModelBinding>>
	memberFastModelOverrides?: Partial<Record<ProductionRole, RoleModelBinding>>
	roleOverrides?: Partial<Record<CrewRole, RolePreference>>
	writerOverride?: WriterSettings
	writerPresetId?: string
}
export function preferences(
	project: DomainProject,
	workId: string,
): Preferences {
	const prefs: Preferences = project.store.getWork(workId)?.metadata ?? {}
	dropLegacyWriterSampling(prefs.writerOverride)
	return prefs
}
export function writePreferences(
	project: DomainProject,
	workId: string,
	patch: Preferences,
) {
	return commitPreferences(project, workId, patch).settingsRevision
}
export function commitPreferences(
	project: DomainProject,
	workId: string,
	patch: Preferences,
	baseline?: Preferences,
) {
	const work = project.store.getWork(workId)
	if (!work) throw new DomainProjectError('not_found', '找不到作品。', workId)
	const previous: Preferences = work.metadata
	if (baseline && previous.settingsRevision !== baseline.settingsRevision)
		throw { code: 'stale_revision', message: '作品设置已更新。' }
	const metadata = {
		...work.metadata,
		...patch,
		settingsRevision: (previous.settingsRevision ?? 0) + 1,
	}
	project.database
		.prepare(
			'UPDATE work SET metadata_json=?,revision=revision+1,updated_at=? WHERE work_id=?',
		)
		.run(JSON.stringify(metadata), Date.now(), workId)
	return {
		settingsRevision: metadata.settingsRevision,
		workRevision: work.revision + 1,
	}
}
export function settingsRevision(
	prefs: Preferences,
	planRevision: string,
	global?: unknown,
) {
	return createHash('sha256')
		.update(
			JSON.stringify([
				prefs.settingsRevision ?? 0,
				prefs.memberModelOverrides,
				planRevision,
				global,
			]),
		)
		.digest('hex')
}
export function ensureRevision(expected: string, actual: string) {
	if (expected !== actual)
		throw {
			code: 'stale_revision',
			message: '作品设置已在别处修改，请刷新后重试。',
		}
}
export function effectiveWork(
	doc: Work,
	prefs: Preferences,
	defaults?: CreationDefaults,
): Work {
	if (prefs.settingOverrides === undefined && !defaults) return doc
	const {
		language,
		workflowPreset: _,
		batchingMode: __,
		...fields
	} = { ...defaults, ...prefs.settingOverrides }
	return {
		...doc,
		language: language ?? doc.language,
		settings: { ...defaultWorkSettings(), ...doc.settings, ...fields },
	}
}
export function rolePreference(
	global: RolePreference | undefined,
	local: RolePreference | undefined,
): RolePreference {
	return {
		...global,
		...local,
		toolPermissions: { ...global?.toolPermissions, ...local?.toolPermissions },
	}
}

type RoleDefaults = Partial<Record<CrewRole, RolePreference | undefined>>
const defaults = new WeakMap<DomainProject, RoleDefaults>()
export function bindRoleDefaults(
	project: DomainProject,
	roles: RoleDefaults | undefined,
) {
	if (roles) defaults.set(project, roles)
	else defaults.delete(project)
}
export function inheritedDuty(
	project: DomainProject,
	role: CrewRole,
	stepId: string,
) {
	return defaults
		.get(project)
		?.[role]?.responsibilities?.find((d) => d.stepId === stepId)
}
