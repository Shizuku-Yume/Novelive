import {
	type CompileOptions,
	compileScript,
	type Diagnostic,
} from '@novelive/format/script'

/**
 * Shared NVS helpers of the writer pipeline: deterministic output cleanup,
 * writer-preset replacements, compile diagnostics formatting, and the NVS
 * grammar reference embedded in the writer system prompt.
 */

/** Strip transport decoration the model tends to add: BOM, CRLF, one outer markdown fence. */
export function cleanNvsOutput(text: string): string {
	return text
		.replace(/^﻿/, '')
		.replace(/\r\n?/g, '\n')
		.trim()
		.replace(/^```(?:nvs|text|txt)?[^\S\n]*\n([\s\S]*?)\n```$/i, '$1')
}

/**
 * Writer-preset output replacement rules, applied in order, before compile
 * (spec §4.3: replacements 在编译前对模型输出做确定性替换). Literal substring
 * replacement — the preset editor documents them as plain find/replace rows.
 */
export function applyReplacements(
	text: string,
	replacements: readonly { find: string; replace: string }[],
): string {
	let result = text
	for (const { find, replace } of replacements) {
		if (!find) continue
		result = result.split(find).join(replace)
	}
	return result
}

/** Compile one scene draft as a standalone chapter fragment, without id assignment. */
export function compileSceneDraft(
	nvs: string,
	options: CompileOptions,
): { ok: boolean; diagnostics: Diagnostic[] } {
	const compiled = compileScript(nvs, { ...options, sceneIds: undefined })
	return {
		ok: compiled.ok,
		diagnostics: compiled.diagnostics,
	}
}

/** Render diagnostics for the model: line, code, message and the fix hint, nothing else. */
export function formatDiagnostics(diagnostics: readonly Diagnostic[]): string {
	return diagnostics
		.map(
			({ line, col, code, message, hint }) =>
				`line ${line}:${col} ${code}: ${message} — ${hint}`,
		)
		.join('\n')
}

/**
 * The NVS grammar reference: one stable block embedded in the writer system
 * prompt. Written once, in English, matching `parse.ts`/`grammar.ts` exactly.
 */
export const nvsReference = [
	'## NVS script format',
	'',
	'A scene is a header, a source line, a blank line, then body lines:',
	'',
	'    scene <title>',
	'    source p0001-p0003',
	'',
	'    : narration text',
	'    character-id: dialogue text',
	'    character-id (inner): inner monologue text',
	'    character-id as 显示名: dialogue shown under an alias',
	'    @caption text shown as a screen caption',
	'    @wait 1.5',
	'',
	'Rules:',
	'- `source` is an inclusive paragraph range `source pNNNN-pNNNN` (`source pNNNN` for one paragraph).',
	'- Narration has no speaker: the line starts with `: `. Dialogue and inner speech use a bible character id exactly as given.',
	'- End a text line with ` cont` to continue it without a click; otherwise the line advances on click.',
	'- Inline formatting: `{em}…{/em}`, `{b}…{/b}`, `{dim}…{/dim}`, `{whisper}…{/whisper}`, `{shout}…{/shout}`, `{glitch}…{/glitch}`, `{hl}…{/hl}`; `{{` is a literal brace. `{wait 0.5}` pauses inside a line; `{ruby …}` annotates; registered custom marks use the same `{name}…{/name}` form.',
	'- Stage directions are `@`-commands on their own lines: `@bg`, `@show`, `@hide`, `@move`, `@face`, `@costume`, `@cg`, `@fg`, `@camera`, `@shake`, `@zoom`, `@particle`, `@mask`, `@filter`, `@wait`. Never invent asset ids: only reference assets the context pack lists, and prefer leaving staging to the art director — writers add staging only where the performance density rule asks for it.',
	'- Never write `#xxxx` line ids yourself; ids are assigned when the script is saved.',
].join('\n')

/**
 * One canonical NVS example per adaptation density (spec §4.3: system 放
 * 每种改编密度一段示例). Examples are deliberately source-language-neutral;
 * the writer writes in the work's target language.
 */
export const adaptationExamples: Record<
	'faithful' | 'balanced' | 'condensed',
	string
> = {
	faithful: [
		'### Example — faithful adaptation',
		'Source: p0007 暮色四合，一只纸船从桥洞下漂出来，顺着水势打着旋，慢慢向河心漂去。',
		'',
		'    scene 桥下',
		'    source p0007',
		'',
		'    : 暮色四合。',
		'    : 一只纸船从桥洞下漂出来。 cont',
		'    : 它顺着水势打着旋，慢慢向河心漂去。',
		'',
		'Sentence order is preserved; long sentences split without losing a single fact.',
	].join('\n'),
	balanced: [
		'### Example — balanced adaptation',
		'Source: p0012 她抬起头，眼里还有泪光，却忽然笑了："你果然还是来了。"他没有回答，只是把伞往她那边又倾了倾。',
		'',
		'    scene 雨檐下',
		'    source p0012',
		'',
		'    : 她抬起头，眼里还有泪光，却忽然笑了。',
		'    heroine: 你果然还是来了。',
		'    : 他没有回答，只是把伞往她那边又倾了倾。',
		'',
		'One to three lines per paragraph, thirty to seventy characters each; every fact accounted for.',
	].join('\n'),
	condensed: [
		'### Example — condensed adaptation',
		'Source: p0021 车间里机器轰鸣，铁屑飞溅，他在流水线上站了整整十一个小时，晚饭只是一块冷掉的馒头，可想到家里等着米下锅的弟弟妹妹，他又觉得这一天总算没有白熬。',
		'',
		'    scene 车间',
		'    source p0021',
		'',
		'    : 机器轰鸣，铁屑飞溅。 cont',
		'    : 十一个小时，一块冷馒头。 cont',
		'    hero (inner): 想到弟弟妹妹，这一天总算没有白熬。',
		'',
		'Zero to two short narration lines per paragraph, fifteen to forty-five characters; the paragraph is still accounted for.',
	].join('\n'),
}
