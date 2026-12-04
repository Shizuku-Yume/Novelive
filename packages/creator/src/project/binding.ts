/**
 * 绑定文件格式（`dataDir/projects/<workId>`）：第一行工程目录，可选第二行
 * 作品名（写入方随行记住）。书库的 unreadable 行拿第二行当标题——文件夹
 * 读不到时创作者仍能认出是哪部作品。老绑定只有一行目录，按没有标题读，
 * 绝不因格式升级拒绝旧文件。
 *
 * 这是绑定文件读写的唯一事实来源：所有读取方（书库、编辑器、设定集、
 * 用量、运行时）都经 parseBinding 剥掉标题行，绝不各自 split('\n')[0]——
 * 整文件读出当路径会把「目录\n标题」拼成不存在的目录。模块故意零依赖：
 * 编辑器/设定集/用量的会话打开都要读绑定目录，放到 project/library 会把
 * 整个导入向导依赖图（epub/docx/pdf）拖进每一条只想要第一行文本的读取
 * 路径，并构成 usage ↔ library 的循环导入。
 */
export type Binding = {
	directory: string
	title?: string
}

export function parseBinding(content: string): Binding {
	const lines = content.split('\n')
	return { directory: lines[0], title: lines[1] || undefined }
}

export function formatBinding(directory: string, title?: string) {
	return title ? `${directory}\n${title}` : directory
}
