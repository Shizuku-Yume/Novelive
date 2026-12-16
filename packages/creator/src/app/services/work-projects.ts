import { projectFiles } from '@novelive/format/model'
import { AgentRuntimeError } from '../../agent-runtime'
import { DomainProject, DomainProjectError } from '../../domain'

export interface WorkProjectRegistryOptions {
	resolveProjectDir: (workId: string) => Promise<string | null>
	isClosed: () => boolean
}

export interface WorkProjectRegistry {
	openForWork(workId: string): Promise<DomainProject>
	getOpen(workId: string): DomainProject | undefined
	registerOpen(workId: string, project: DomainProject): void
	isTrackedOpen(project: DomainProject): boolean
	evictWork(workId: string): Promise<void>
	closeAll(): Promise<void>
}

async function hydrateWorkFromFormatMetadata(
	project: DomainProject,
	workId: string,
): Promise<void> {
	if (project.store.getWork(workId)) return
	try {
		const series = await project.readOptional(projectFiles.series)
		if (!series) return
		for (const volumeId of series.volumeIds) {
			const volume = await project.readOptional(projectFiles.volume(volumeId))
			if (!volume?.workIds.includes(workId)) continue
			const workDoc = await project.readOptional(
				projectFiles.work(volumeId, workId),
			)
			if (!workDoc) continue
			project.store.upsertWork({
				workId,
				volumeId,
				title: workDoc.title,
				status: 'idle',
			})
			for (let idx = 0; idx < workDoc.chapterIds.length; idx += 1) {
				const chapterId = workDoc.chapterIds[idx]
				const chapterDoc = await project.readOptional(
					projectFiles.chapter({ workId, volumeId, chapterId }),
				)
				if (chapterDoc && !project.store.getChapter(workId, chapterId)) {
					project.store.upsertChapter({
						workId,
						chapterId,
						volumeId,
						title: chapterDoc.title,
						seq: idx + 1,
						status: chapterDoc.published ? 'published' : 'pending',
						published: Boolean(chapterDoc.published),
					})
				}
			}
			break
		}
	} catch {
		// If format metadata is partial, let caller handle missing work record explicitly
	}
}

export function createWorkProjectRegistry(
	options: WorkProjectRegistryOptions,
): WorkProjectRegistry {
	const projects = new Map<string, Promise<DomainProject>>()
	const openProjects = new Set<DomainProject>()
	const openProjectsByWork = new Map<string, DomainProject>()

	return {
		async openForWork(workId: string): Promise<DomainProject> {
			if (options.isClosed()) {
				throw new AgentRuntimeError({
					code: 'aborted',
					title: '服务正在关闭',
					message: '创作端正在关闭，无法打开工程。',
					suggestion: '请稍后重试。',
					actions: ['none'],
					retryable: false,
				})
			}
			const existing = projects.get(workId)
			if (existing) {
				return existing
			}
			const opening = (async () => {
				const dir = await options.resolveProjectDir(workId)
				if (!dir) {
					throw new DomainProjectError(
						'not_found',
						`找不到作品对应的本地工程目录`,
						workId,
					)
				}
				const project = await DomainProject.open(dir)
				openProjects.add(project)
				openProjectsByWork.set(workId, project)
				await hydrateWorkFromFormatMetadata(project, workId)
				return project
			})().catch((error) => {
				projects.delete(workId)
				throw error
			})
			projects.set(workId, opening)
			return opening
		},

		getOpen(workId: string): DomainProject | undefined {
			return openProjectsByWork.get(workId)
		},

		registerOpen(workId: string, project: DomainProject): void {
			openProjectsByWork.set(workId, project)
		},

		isTrackedOpen(project: DomainProject): boolean {
			return openProjects.has(project)
		},

		async evictWork(workId: string): Promise<void> {
			const opening = projects.get(workId)
			projects.delete(workId)
			const opened = openProjectsByWork.get(workId)
			openProjectsByWork.delete(workId)
			if (opening) {
				try {
					const project = await opening
					openProjects.delete(project)
					if (openProjectsByWork.get(workId) === project) {
						openProjectsByWork.delete(workId)
					}
					project.close()
				} catch {
					// Ignore open errors during eviction
				}
			} else if (opened) {
				openProjects.delete(opened)
				opened.close()
			}
		},

		async closeAll(): Promise<void> {
			const pendingProjects = [...projects.values()]
			projects.clear()
			openProjectsByWork.clear()
			const settled = await Promise.allSettled(pendingProjects)
			for (const res of settled) {
				if (res.status === 'fulfilled') {
					openProjects.delete(res.value)
					res.value.close()
				}
			}
			for (const project of openProjects) {
				project.close()
			}
			openProjects.clear()
		},
	}
}
