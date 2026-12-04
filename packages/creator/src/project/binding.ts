/**
 * 绑定文件格式：一行目录，可选第二行作品名（remember 时写入）。
 * 书库的 unreadable 行拿它当标题——文件夹读不到时创作者仍能认出是哪部
 * 作品。老绑定只有一行目录，按没有标题读，绝不因格式升级拒绝旧文件。
 *
 * 这个模块故意零依赖：编辑器/设定集/用量的会话打开都要读绑定目录，
 * 放到 project/library 会把整个导入向导依赖图（epub/docx/pdf）拖进
 * 每一条只想要第一行文本的读取路径，并构成 usage ↔ library 的循环导入。
 */
export function parseBinding(content: string) {
	const lines = content.split('\n')
	return { directory: lines[0], title: lines[1] || undefined }
}

export function formatBinding(directory: string, title?: string) {
	return title ? `${directory}\n${title}` : directory
}
