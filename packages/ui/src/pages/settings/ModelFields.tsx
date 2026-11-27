import { useState } from 'react'
import { Field, TextInput } from '../../components/Form'
import { msg, scoped } from '../../i18n'

const t = scoped('settings')

export const themes = [
	['light', msg('亮')],
	['dark', msg('暗')],
	['system', msg('跟随系统')],
] as const

const formats = [
	['openai-completions', msg('OpenAI 兼容')],
	['openai-responses', 'OpenAI Responses'],
	['anthropic-messages', msg('Anthropic 格式')],
] as const

export const formatLabel = (format: string) => {
	const hit = formats.find(([name]) => name === format)?.[1]
	return hit ? t(hit) : t('未知格式')
}

/** 接入点格式下拉选项（welcome 与设置共用） */
export const formatOptions = formats
/** 已保存 API Key 的遮罩占位符：输入框拿到焦点时清空，避免误保存遮罩本身。 */
function unmaskApiKey(value: string, focused: boolean): string {
	return focused && value === '••••' ? '' : value
}

export function ApiKeyInput({
	value,
	disabled,
	onChange,
}: {
	value: string
	disabled?: boolean
	onChange(value: string): void
}) {
	const [focused, setFocused] = useState(false)
	return (
		<Field label="API Key">
			<TextInput
				type="password"
				autoComplete="new-password"
				value={unmaskApiKey(value, focused)}
				disabled={disabled}
				placeholder="sk-…"
				onFocus={() => setFocused(true)}
				onBlur={() => setFocused(false)}
				onChange={onChange}
			/>
		</Field>
	)
}
