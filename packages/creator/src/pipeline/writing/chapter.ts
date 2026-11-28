import {
	type CompiledScene,
	type CompileOptions,
	compileScript,
} from '@novelive/format/script'
import type { ProposedMark } from './marks.js'
import { planChapter } from './plan.js'
import { sceneParagraphs, writeScene } from './scene-write.js'
import type {
	SceneWriteOutcome,
	WriteChapterInput,
	WriteChapterResult,
	WriteOptions,
	WriteSceneInput,
} from './types.js'

/**
 * Chapter orchestration (spec §4.3): `chapter.plan` once, then `scene.write`
 * per scene in writing order — scenes are serial because each inherits the
 * previous scene's last line and the continuity ledger. A scene that fails
 * never aborts the chapter: it lands as a flagged best-effort draft (需要处理)
 * and the next scene starts from its end all the same.
 */

/** Last visible text line of a scene NVS, for the continuity hand-off. */
function lastLine(nvs: string): string | undefined {
	const lines = nvs
		.split('\n')
		.map((line) => line.trim())
		.filter(
			(line) =>
				line.length > 0 &&
				!line.startsWith('scene') &&
				!line.startsWith('source') &&
				!line.startsWith('@'),
		)
	return lines.at(-1)
}

function compileSceneAlone(
	nvs: string,
	options: CompileOptions,
): CompiledScene | undefined {
	const compiled = compileScript(nvs, options)
	if (!compiled.ok || compiled.scenes.length !== 1) return undefined
	return compiled.scenes[0]
}

/**
 * Write a whole chapter: plan, then scenes in order. The result always
 * carries a full chapter script — degraded scenes included — plus the
 * per-scene outcomes and the compiled scenes the review loop consumes.
 */
export async function writeChapterScript(
	input: WriteChapterInput,
	options: WriteOptions,
): Promise<WriteChapterResult> {
	const planned = await planChapter(input, options)
	const plan: WriteChapterResult['plan'] = planned.policyBlocked
		? { ...planned, needsAttention: true, policyBlocked: true }
		: planned
	const outcomes: SceneWriteOutcome[] = []
	let previousEnding: string | undefined
	for (const scene of plan.scenes) {
		options.signal?.throwIfAborted()
		const outcome = await writeScene(
			{
				...input,
				scene,
				...(previousEnding ? { previousEnding } : {}),
			},
			options,
			`write:${input.chapterId}:scene:${scene.index}`,
		)
		outcomes.push(outcome)
		previousEnding = lastLine(outcome.nvs) ?? previousEnding
	}
	return assembleChapter(input, options, plan, outcomes)
}

/**
 * Write exactly one scene outside the chapter loop: the editor's scene
 * rewrite and the desensitization re-write of one moderated scene (§4.9).
 * `input.scene` carries the range the output must cover; `input.redLines`
 * and `input.rewrite` shape the assignment.
 */
export async function writeOneScene(
	input: WriteSceneInput,
	options: WriteOptions,
): Promise<SceneWriteOutcome> {
	return writeScene(
		input,
		options,
		`write:${input.chapterId}:rewrite:${input.scene.from}-${input.scene.to}`,
	)
}

function assembleChapter(
	input: WriteChapterInput,
	options: WriteOptions,
	plan: WriteChapterResult['plan'],
	outcomes: SceneWriteOutcome[],
): WriteChapterResult {
	const script = formatScriptFromScenes(outcomes.map(({ nvs }) => nvs))
	const chapterCompileOptions: CompileOptions = {
		...options.script,
		paragraphIds: input.paragraphs.map(({ id }) => id),
	}
	const whole = compileScript(script, chapterCompileOptions)
	const markSuggestions = dedupeMarks(
		outcomes.flatMap(({ proposedMarks }) => proposedMarks),
	)
	const needsAttention =
		plan.needsAttention ||
		Boolean(plan.policyBlocked) ||
		outcomes.some((outcome) => outcome.needsAttention)
	const policyBlockedScenes = outcomes
		.filter((outcome) => outcome.policyBlocked)
		.map(({ index }) => index)
	if (whole.ok)
		return {
			ok: true,
			script,
			compiled: whole.scenes,
			scenes: outcomes,
			markSuggestions,
			needsAttention,
			policyBlockedScenes,
			plan,
		}
	// Chapter-level compile failed although scenes compile locally — typically
	// because a degraded scene kept a broken range. Compile each scene alone
	// against its own range so the review loop still gets anchored scenes for
	// everything salvageable; the rest is flagged in `scenes` already.
	const compiled: CompiledScene[] = []
	for (const outcome of outcomes) {
		const scenePlan = plan.scenes[outcome.index]
		if (!scenePlan) continue
		const paragraphs = sceneParagraphs(
			input.paragraphs,
			scenePlan.from,
			scenePlan.to,
		)
		const alone = compileSceneAlone(outcome.nvs, {
			...options.script,
			paragraphIds: paragraphs.map(({ id }) => id),
			sceneIds: undefined,
		})
		if (alone) compiled.push(alone)
	}
	return {
		ok: false,
		script,
		compiled,
		scenes: outcomes,
		markSuggestions,
		needsAttention: true,
		policyBlockedScenes,
		plan,
		compileDiagnostics: whole.diagnostics,
	}
}

/** Join scene texts into one chapter document, one blank line between scenes. */
function formatScriptFromScenes(scenes: readonly string[]): string {
	return scenes
		.map((scene) => scene.trimEnd())
		.filter((scene) => scene.length > 0)
		.join('\n\n')
}

function dedupeMarks(marks: readonly ProposedMark[]): ProposedMark[] {
	const seen = new Set<string>()
	const result: ProposedMark[] = []
	for (const mark of marks) {
		if (seen.has(mark.name)) continue
		seen.add(mark.name)
		result.push(mark)
	}
	return result
}
