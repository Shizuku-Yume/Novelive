<div align="center">
  <img src="./apps/desktop/assets/icons/linux/256x256.png" width="96" height="96" alt="Novelive" />
  <h1>Novelive</h1>
  <p>让喜欢的小说在舞台上活过来，带着立绘、场景、运镜与演出点开即玩。</p>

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
    <a href="#下载与安装">下载与安装</a> ·
    <a href="#核心特性">核心特性</a> ·
    <a href="#创作工作流">创作工作流</a> ·
    <a href="#技术栈">技术栈</a> ·
    <a href="#本地开发与打包">本地开发与打包</a>
  </p>
</div>

读到喜欢的小说时，难免会去想那些人物站在光影里说话的样子。Novelive 想做的事很直接：把原著交进来，让 Novelive Agent 从梳理全书设定集开始，慢慢把它做成一部有立绘、背景、CG、运镜与舞台演出的视觉小说。

整个过程里，你只需要守住两处拍板：主视觉与主要角色定妆时确认一次气质，第一章做好后亲自点开试玩一遍。基调定下来，其余章节就在后台按卷陆续生成；哪句台词想亲手改改、哪个表情不够贴切，或者某一帧画面想推倒重来，随时进编辑器调台词、换立绘、重写单段或重绘那一张。

要是你只想好好看故事，打开别人分享的 `.novelive` 作品包就行，不配任何 API Key、断着网也能直接开玩。

内置简体中文、繁體中文、English 与日本語界面，提供浅色与深色两套主题。

## 下载与安装

当前版本：`0.1.0`。前往 [GitHub Releases](https://github.com/Shizuku-Yume/Novelive/releases) 下载对应系统的安装包：

| 平台 | 安装包文件 | 说明 |
| --- | --- | --- |
| Windows（x64） | `Novelive-<version>-win-x64.exe` | NSIS 安装包 |
| macOS（Apple Silicon） | `Novelive-<version>-mac-arm64.dmg` / `.zip` | 适用于 Apple Silicon 机型 |
| Linux（x64） | `Novelive-<version>-linux-x86_64.AppImage` | AppImage 独立可执行文件 |

### 自动更新

打包版应用启动后会检查 `Shizuku-Yume/Novelive` 的最新 GitHub Release。Windows（NSIS）与 Linux（AppImage）支持在应用内下载更新并在确认后重启安装；macOS（DMG）会提示打开下载链接手动更新。

## 核心特性

### 离线游玩 `.novelive` 作品包

- **开箱即玩**：播放器不依赖任何模型配置，支持系统文件关联双击打开或应用内导入，导入后会在本地保留独立副本，删掉原文件也不会影响游玩。
- **PixiJS 8 演出舞台**：渲染背景、角色立绘、CG、前景、镜头运镜、粒子、遮罩与滤镜效果。
- **丰富的文本表达**：支持对白、内心独白、旁白、字幕四种文本样式，以及作品自定义文本标记、注音（ruby）、句中停顿与文字变速。
- **阅读与存档体验**：支持自动播放、跳过已读、历史记录回溯与跳回、隐藏界面、字号与语速调节、快存与普通存档、跨章回滚和章节目录重看。更新新版作品包时按 ID 自动迁移存档，并将旧版作品包移入回收站。

### Novelive Agent 小说改编

- **多种原著格式与长篇层级**：支持导入 TXT、EPUB、Markdown、DOCX 以及可提取文字的 PDF；工程采用「系列 → 卷 → 作品 → 章节」层级，续作可以直接加入已有系列，沿用角色和世界观设定。
- **全书理解与两处人工确认**：先逐章预览全书并按卷综合生成设定集与术语表，在**确认点 1（主视觉与主要角色造型）**和**确认点 2（第一章可玩成品试玩）**暂停等待确认；确认定调后，剩余章节按卷在后台连续制作。
- **美术资产组织与本地高清处理**：素材按「角色 → 造型 → 表情（透明底立绘）」「地点 → 变体」与 CG 归档；应用内置基于 `upscayl-bin`（ncnn-vulkan，不依赖 CUDA）的本地放大降噪工具（默认 2K、可选 4K，提供动漫、快速、保留细节三档模型），以及基于 ONNX Runtime（U²-NetP）的本地抠图能力。
- **剧本编辑器与对话式精修**：可以直接编辑台词、旁白、表情与文本标记，保存章节或作品级创作规则，对照原文并双向跳转，支持撤销与持久修改历史；也可以通过 Agent 对话面板或编辑器发起单场景重写（支持差异勾选）、单图重绘、修改设定集与多分支对话。
- **队列调度与分享导出**：支持多作品排队、章节优先、立即停止与崩溃恢复，支持系统托盘后台运行与制作期间防休眠。完成的作品可按单部、整卷或整个系列导出为 `.novelive`（默认不含原文，可选附带），也可以把已导出的 `.novelive` 重新导入为工程继续编辑。

### 多供应商模型与用量统计

- **灵活接入供应商**：可在设置页添加多个模型供应商，支持 OpenAI 兼容、OpenAI Responses 与 Anthropic Messages 三种接口格式。
- **目录匹配与连通性测试**：支持从供应商自动拉取模型列表、一键匹配 OpenRouter 目录补全上下文长度与识图能力，以及单模型测试。
- **角色化分配模型**：支持为 5 个核心角色（快速、主模型、写作、视觉、图片）和 10 个细分生产角色分别指派模型。
- **本地加密与消费透明**：API Key 仅在本机配置文件中加密保存，界面上掩码展示；用量面板按作品、制作阶段和模型统计 token 消耗与参考金额。

## 创作工作流

```mermaid
flowchart LR
  A["导入小说原文<br/>TXT / EPUB / MD / DOCX / PDF"] --> B["逐章预览全书<br/>按卷生成设定集与术语表"]
  B --> C["确认点 1<br/>主视觉与主要角色造型"]
  C --> D["制作第一章<br/>生成剧本与分镜素材"]
  D --> E["确认点 2<br/>试玩第一章成品"]
  E --> F["后台按卷连续制作<br/>其余章节"]
  F --> G["编辑器精修<br/>场景重写 / 单图重绘"]
  G --> H["导出 .novelive<br/>单部 / 整卷 / 整个系列"]
```

## 技术栈

| 领域 | 使用技术 |
| --- | --- |
| 桌面宿主与构建 | Electron 45、electron-vite 6、Vite 7、electron-builder 26、electron-updater |
| 前端界面 | React 19、TypeScript 5.9、React Router 6、CSS Modules、lucide-react、i18next / react-i18next、Fontsource（离线内置字体） |
| 演出舞台与编辑器 | PixiJS 8（含 `pixi-filters`）、CodeMirror 6、assistant-ui、Streamdown |
| Agent 与模型底座 | `@earendil-works/pi-ai`、`@earendil-works/pi-agent-core`、`@earendil-works/pi-schema`、OpenAI SDK、`js-tiktoken` |
| 视觉与本地推理 | sharp（libvips）、`upscayl-bin`（ncnn-vulkan，内置 Real-ESRGAN Anime / AnimeVideoV3 / 4x-NMKD-YandereNeo 权重）、ONNX Runtime（`onnxruntime-node` + U²-NetP） |
| 存储、解析与打包 | `node:sqlite`（Node 24 内置）、`yauzl` / `yazl`（流式 `.novelive` 作品包）、`pdfjs-dist` / `parse5` / `saxes` / `mdast` / `@zip.js/zip.js` |
| 工程化与测试 | pnpm 12 Workspaces、Biome、Stylelint、Vitest、Playwright |

## 本地开发与打包

### 环境准备

- Node.js `24.22.3`
- pnpm `12.21.0`
- Linux 环境额外需要 `patchelf`（≥ `0.19`）与 `binutils`，供 `postinstall` 阶段的 `sharp` 修补脚本（`tools/patch-sharp.mjs`）使用。

### 常用命令

```bash
# 安装依赖
pnpm install --frozen-lockfile

# 启动 Electron 开发模式
pnpm dev

# 构建桌面应用
pnpm build

# 运行类型检查、代码检查（Biome / Stylelint）与 Vitest 测试
pnpm check

# 使用离线回放模式运行检查
NL_REPLAY=strict pnpm check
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
| `apps/desktop` | Electron 桌面端主进程、IPC、托盘通知与打包配置 |
| `packages/ui` | 共享前端界面、播放器交互与多语言文案 |
| `packages/creator` | Novelive Agent 创作流水线、模型调度与本地视觉管线 |
| `packages/player` | 基于 PixiJS 8 的视觉小说舞台播放器 |
| `packages/format` | `.novelive` 作品格式、流式编解码与工程数据规范 |
| `tools/` | 开发桥接、图标生成、模型权重拉取、打包与质量检查脚本 |

## 相关文档

- [产品概述](./docs/product.md)
- [界面与流程](./docs/ux.md)
- [创作流水线](./docs/creation-pipeline.md)
- [视觉管线](./docs/visuals.md)
- [作品格式与工程](./docs/work-format.md)
- [设定集与术语表](./docs/bible.md)
- [播放器](./docs/player.md)
- [系统架构](./docs/architecture.md)

## 开源协议

本项目基于 [GNU Affero General Public License v3.0 (GNU AGPL-3.0)](./LICENSE) 开源。
