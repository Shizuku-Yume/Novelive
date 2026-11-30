import type { AgentTool } from '@earendil-works/pi-agent-core'
import { obj, opt, str } from '@earendil-works/pi-schema'
import { projectFiles } from '@novelive/format/model'
import { requireChapter } from './lookup'
import type { ReadToolsOptions } from './options'
import { toolText } from './respond'

/* ---- read_rules ---- */

export function readRulesTool(
	options: ReadToolsOptions,
): AgentTool<typeof parameters> {
	const parameters = obj({ chapterId: opt(str()) })
	return {
		name: 'read_rules',
		label: 'read_rules',
		description:
			'Read the standing rules of this work: adaptation notes (requirements), work-wide rules, and per-chapter rules. ' +
			'Use it before proposing rule changes or when the creator asks what the adaptation currently follows. ' +
			'Pass chapterId to see that chapter’s own rules as well.',
		parameters,
		async execute(_id, { chapterId }) {
			const { project, volumeId, workId } = options
			const work = await project.read(projectFiles.work(volumeId, workId))
			const lines: string[] = []
			if (work.settings.requirements.trim())
				lines.push(`adaptation notes: ${work.settings.requirements.trim()}`)
			if (work.settings.rules.length) {
				lines.push('work rules:')
				for (const [index, rule] of work.settings.rules.entries())
					lines.push(`- work rule ${index + 1}: ${rule}`)
			} else lines.push('work rules: (none yet)')
			const chapters = Object.keys(work.settings.chapterRules).filter(
				(id) => work.settings.chapterRules[id]?.length,
			)
			if (chapterId !== undefined) {
				await requireChapter(options, chapterId)
				const rules = work.settings.chapterRules[chapterId] ?? []
				lines.push(
					rules.length
						? `chapter ${chapterId} rules:`
						: `chapter ${chapterId} has no chapter-specific rules.`,
				)
				for (const [index, rule] of rules.entries())
					lines.push(`- chapter rule ${index + 1}: ${rule}`)
			} else if (chapters.length) {
				lines.push(
					`chapters with their own rules: ${chapters.join(', ')} — pass chapterId to read them.`,
				)
			}
			lines.push(
				'propose_rule adds a rule after creator approval; diff_versions shows how rules changed over time.',
			)
			return toolText(lines.join('\n'))
		},
	}
}
