<div align="center">
  <img src="./apps/desktop/assets/icons/linux/256x256.png" width="96" height="96" alt="Novelive" />
  <h1>Novelive</h1>
  <p>让喜欢的小说在舞台上活过来，带着立绘、场景、运镜与演出点开即玩。</p>

  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong>
  </p>

  <p>
    <a href="https://github.com/Shizuku-Yume/Novelive/releases">
      <img src="https://img.shields.io/github/v/release/Shizuku-Yume/Novelive?include_prereleases&style=flat-square&label=Release" alt="Release" />
    </a>
    <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-4a5568?style=flat-square" alt="Platforms" />
    <img src="https://img.shields.io/badge/Electron-45-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron" />
    <img src="https://img.shields.io/badge/React-19-20232A?style=flat-square&logo=react&logoColor=61DAFB" alt="React" />
    <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
    <a href="./LICENSE">
      <img src="https://img.shields.io/badge/License-AGPL--3.0-blue?style=flat-square" alt="License" />
    </a>
  </p>

  <p>
    <a href="#能做什么">能做什么</a> ·
    <a href="#如何开始">如何开始</a> ·
    <a href="#核心特性">核心特性</a> ·
    <a href="#创作工作流">创作工作流</a> ·
    <a href="#技术栈">技术栈</a> ·
    <a href="#本地开发与打包">本地开发与打包</a>
  </p>
</div>

读到喜欢的小说，常会想象书里的人物站在眼前说话的样子。Novelive 是一款桌面应用，想把这份想象做成点开就能玩的视觉小说。导入原著后，Novelive Agent 会完成剧本改编与美术制作，你只需在两个关键节点把关；也可以直接打开别人分享的 `.novelive` 作品包离线游玩。

## 能做什么

- **创作**：导入小说原文，由 Novelive Agent 制作角色立绘、背景、CG、剧本与舞台演出，并在两个确认点交给你确认。成品可在内置编辑器中逐场微调。
- **游玩**：直接打开别人分享的 `.novelive` 作品包，无需配置任何模型或 API Key，离线即可运行。

界面支持简体中文、繁體中文、English 与日本語，提供浅色、深色与跟随系统三种主题。

## 如何开始

前往 [GitHub Releases](https://github.com/Shizuku-Yume/Novelive/releases) 下载对应系统的安装包（Windows x64、macOS Apple Silicon 与 Linux x64）。首次启动时，欢迎页会引导你选择「创作」或「游玩」。

### 游玩作品

双击 `.novelive` 文件或在应用内导入作品包即可开始阅读。应用会在本地保留独立副本，移动或删除原文件不会影响后续游玩。

### 改编自己的小说

1. 打开「设置 → 模型配置」，添加模型供应商并填写 API Key，再为各角色分配模型。
2. 新建工程并导入小说原文，按需核对书籍信息与章节划分。
3. Agent 通读全书并按卷整理设定集与术语表后，会停在**确认点 1**，由你选定主视觉与主要角色造型。
4. 第一章制作完成后停在**确认点 2**，试玩满意后再点击「继续制作」。
5. 其余章节会在后台继续完成。随时可以进编辑器精修场景，完成后导出为 `.novelive` 作品包。

## 核心特性

### 离线游玩 `.novelive` 作品包

- **开箱即玩**：无需配置模型或 API Key，支持双击文件直接打开或应用内导入，并在本地保留独立副本。
- **生动的演出舞台**：融合分层背景、透明底角色立绘、CG、前景层、镜头运镜、粒子效果与画面滤镜。
- **丰富的文本表达**：区分对白、内心独白、旁白与字幕，支持自定义文本样式、注音、句中停顿与文字速度调节。
- **舒适的阅读与存档体验**：支持自动播放、跳过已读、历史记录跳回、隐藏界面、字号与阅读速度调节、快存与多槽位存档、跨章回滚和章节重看；更新新版作品包时会自动迁移原有存档。

### Novelive Agent 小说改编

- **多格式导入与系列管理**：支持导入 TXT、EPUB、Markdown、DOCX 以及可提取文字的 PDF；工程按「系列 → 卷 → 作品 → 章节」组织，续作可以直接沿用已有角色与世界观设定。
- **全书理解与两处把关**：先逐章预览全书并按卷生成设定集与术语表，只在确认主要角色造型与主视觉、以及试玩第一章成品时暂停两次，其余章节在后台连续制作。
- **规整的美术资产与本地处理**：统一整理角色造型、表情、地点场景与 CG，内置本地高清放大与去背景能力，让角色立绘自然融入舞台。
- **剧本编辑与对话精修**：直接修改台词、旁白、表情与文本样式，保存写作规则，在剧本与原文之间双向跳转，也可以随时让 Agent 重写场景或重绘插图。
- **后台排队与灵活导出**：支持多作品排队、系统托盘后台运行、制作期间防休眠与崩溃恢复。可按单部作品、整卷或整个系列导出 `.novelive`（默认不含原文，可按需附带），导出的作品包也能重新导入继续编辑。

### 多模型配置与用量统计

- **多供应商接入**：支持添加 OpenAI 兼容、OpenAI Responses 与 Anthropic 格式的模型供应商，拉取并测试模型，自动匹配模型信息。
- **按角色灵活分配**：既可以为几个核心创作角色指定模型，也能按具体制作环节单独指派。
- **本地加密与消费统计**：API Key 会在本地加密保存，界面仅作掩码展示；用量面板按作品、制作阶段和模型统计 token 消耗与参考费用。

## 创作工作流

```mermaid
flowchart LR
  A["导入小说原文<br/>TXT / EPUB / MD / DOCX / PDF"] --> B["逐章预览全书<br/>按卷生成设定集与术语表"]
  B --> C["确认点 1<br/>主视觉与主要角色造型"]
  C --> D["制作第一章<br/>剧本与美术素材"]
  D --> E["确认点 2<br/>试玩第一章成品"]
  E --> F["后台连续制作<br/>其余章节"]
  F --> G["编辑器精修<br/>场景重写与单图重绘"]
  G --> H["导出 .novelive<br/>单部 / 整卷 / 系列"]
```

## 技术栈

| 领域 | 使用技术 |
| --- | --- |
| 桌面宿主与构建 | Electron 45、electron-vite 6、Vite 7、electron-builder 26、electron-updater |
| 前端界面 | React 19、TypeScript 5.9、React Router 6、CSS Modules、lucide-react、i18next / react-i18next、Fontsource（离线内置字体） |
| 演出舞台与编辑器 | PixiJS 8（`pixi-filters`）、CodeMirror 6、`@assistant-ui/react`、Streamdown |
| Agent 与模型底座 | `@earendil-works/pi-ai`、`@earendil-works/pi-agent-core`、`@earendil-works/pi-schema`、OpenAI SDK、`js-tiktoken` |
| 视觉与本地推理 | `sharp`（libvips）、`upscayl-ncnn`（`ncnn-vulkan`，内置 Real-ESRGAN Anime / AnimeVideoV3 / 4x-NMKD-YandereNeo）、ONNX Runtime（`onnxruntime-node` + U²-NetP） |
| 存储、解析与打包 | `node:sqlite`（Node 24 内置）、`yauzl` / `yazl`（流式 `.novelive` 作品包）、`pdfjs-dist` / `parse5` / `saxes` / `mdast-util-from-markdown` / `@zip.js/zip.js` |
| 工程化与测试 | pnpm 12 Workspaces、Biome、Stylelint、Vitest、Playwright |

## 本地开发与打包

### 环境准备

- Node.js `24.22.3`
- pnpm `12.21.0`
- Linux 环境需额外安装 `patchelf`（≥ `0.19`）与 `binutils`，供 `postinstall` 阶段的 `tools/patch-sharp.mjs` 使用。
- Linux 上运行端到端测试需安装 `xvfb`、`x11-utils`（`xprop` / `xdpyinfo`）与 `openbox`：最小化 / 最大化 / 输入焦点由窗口管理器中介，裸 Xvfb 上这些操作是无声的空操作，相关断言会超时失败；测试显示器的虚拟屏幕为 1920x1080，必须大于断言用到的窗口尺寸（无边框窗口恰好铺满屏幕时会被压缩 1 像素）。

### 常用命令

```bash
# 安装依赖
pnpm install --frozen-lockfile

# 启动 Electron 开发模式
pnpm dev

# 通过 WebSocket 桥接启动浏览器开发模式
pnpm dev:web

# 构建桌面应用
pnpm build

# 运行类型检查、Biome / Stylelint 与 Vitest 测试
pnpm check

# 使用离线回放模式运行检查
NL_REPLAY=strict pnpm check

# 构建并运行 Playwright 端到端测试
pnpm test:e2e

# 开发环境测试放大功能时手动拉取 upscayl-ncnn 二进制
# （打包脚本会自动拉取）
node tools/upscale/fetch.mjs
```

在对应操作系统的本机环境打包原生安装包：

```bash
pnpm --filter @novelive/desktop run package:linux
pnpm --filter @novelive/desktop run package:windows
pnpm --filter @novelive/desktop run package:macos
```

### 仓库结构

| 路径 | 职责 |
| --- | --- |
| `apps/desktop` | Electron 主进程、preload、托盘通知、自动更新与打包配置 |
| `packages/ui` | 共享 React UI、播放器交互与多语言本地化 |
| `packages/creator` | Novelive Agent 创作流水线、模型路由、调度与本地视觉管线 |
| `packages/player` | 基于 PixiJS 8 的视觉小说舞台渲染器 |
| `packages/format` | `.novelive` 作品包格式、`.nvs` 剧本解析器与流式编解码器 |
| `tools/` | 开发桥接、图标 / 许可 / 放大工具脚本、打包与评测工具 |

## 相关文档

- [更新日志](./CHANGELOG.md)
- [产品概述](./docs/product.md)
- [界面与流程](./docs/ux.md)
- [创作流水线](./docs/creation-pipeline.md)
- [视觉管线](./docs/visuals.md)
- [作品格式与工程](./docs/work-format.md)
- [设定集与术语表](./docs/bible.md)
- [播放器](./docs/player.md)
- [系统架构](./docs/architecture.md)
- [Agent 运行时](./docs/agent-runtime.md)

## 开源协议

本项目基于 [GNU Affero General Public License v3.0 (GNU AGPL-3.0)](./LICENSE) 开源。
