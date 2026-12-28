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

读到喜欢的小说，常会想象书里的人物站在眼前说话的样子。Novelive 是一款桌面应用，想把这份想象做成点开就能玩的视觉小说。你可以和 Novelive Agent 制作组一起改编小说，每发布一章就能试玩一章；也可以直接打开别人分享的 `.novelive` 作品包离线游玩。

## 能做什么

- **创作**：导入小说原文，可以先试写一段，再由制作组完成剧本、角色立绘、背景、CG 与舞台演出。你可以设置哪些步骤需要确认，也可以在内置编辑器中逐场微调。
- **游玩**：直接打开别人分享的 `.novelive` 作品包，无需配置任何模型或 API Key，离线即可运行。
- **进入故事**：扮演书中人物或自己创建的角色，改写后面的剧情；需要配置语言模型。

界面支持简体中文、繁體中文、English 与日本語，提供浅色、深色与跟随系统三种主题。

## 如何开始

前往 [GitHub Releases](https://github.com/Shizuku-Yume/Novelive/releases) 下载对应系统的安装包（Windows x64、macOS Apple Silicon 与 Linux x64）。首次启动时，在欢迎页选择界面语言，再选「创作」或「只游玩」，也可以直接「跳过引导」。

### 游玩作品

双击 `.novelive` 文件或选择「书库 → 导入作品包」，选中「安装到书库」后点击「安装作品包」。应用会在本地保留独立副本，移动或删除原文件不会影响后续游玩。

### 改编自己的小说

1. 打开「设置 → 模型与供应商」，在「供应商」中添加接口并填写 API Key，再到「角色模型」为制作组分配模型。
2. 选择「书库 → 新建作品」，导入小说原文，选好「流程预设」。想先看看效果，可以点「先看样片」：选一段试写，先看文字，需要时再配图。试写、配图和正式制作分别使用模型额度。
3. 点击「开始制作」，在「制作台」查看各章进度。哪些步骤停下来等你确认，由流程设置决定。要调整本作的流程，打开「作品设置 → 制作流程」。
4. 不用等全书做完，章节一发布就能试玩：在「剧本」里点「预览编辑」，再点全屏。试玩时点击「问制作组」，可以讨论某句台词或提出修改要求。制作台的「成片检查」会指出演出可能有问题的台词。
5. 在「制作台」选择「导出与分享」，导出 `.novelive` 作品包。

用 Novelive 0.4.0 打开旧工程后，0.3.8 将无法再打开它。详见[更新日志](./CHANGELOG.md)。

## 核心特性

### 离线游玩 `.novelive` 作品包

- **开箱即玩**：无需配置模型或 API Key，支持双击文件直接打开或应用内导入，并在本地保留独立副本。
- **生动的演出舞台**：融合分层背景、透明底角色立绘、CG、前景层、镜头运镜、粒子效果与画面滤镜。
- **配乐与环境声**：场景可以播放作者的配乐，以及雨声、风声、人群、炉火或虫鸣，全部支持离线播放。环境声在游玩设置中开启。
- **丰富的文本表达**：区分对白、内心独白、旁白与字幕，支持自定义文本样式、注音、句中停顿与文字速度调节。
- **进入故事**：在自己的工程或导入的作品包里扮演书中人物或原创角色，从任意一场开始，改写后面的剧情。可以从之前的某一句另开一条线、单独和某人交谈，或把一条故事线整理成番外；需要配置语言模型。
- **舒适的阅读与存档体验**：支持自动播放、跳过已读、历史记录跳回、隐藏界面、字号与阅读速度调节、快存与手动存档、跨章回滚和章节重看。更新作品包后，仍能匹配到原句的存档可继续使用；无法匹配的存档会单独保留，不能在新版中读取。

### Novelive Agent 小说改编

- **多格式导入与系列管理**：支持导入 TXT、EPUB、Markdown、DOCX 以及可提取文字的 PDF；工程按「系列 → 卷 → 作品 → 章节」组织，续作可以直接沿用已有角色与世界观设定。
- **制作组会话**：制作组有七个职务：制片、资料员、编剧、审稿、导演、画师和美术监修。在制作台点击任一成员即可打开会话。
- **规整的美术资产与本地处理**：统一整理角色造型、表情、地点场景与 CG，内置本地高清放大与去背景能力，让角色立绘自然融入舞台。
- **剧本编辑与对话精修**：直接修改台词、旁白、表情与文本样式，保存写作规则，在剧本与原文之间双向跳转，也可以随时让制作组重写场景或重绘插图。制作组提议的规则经你确认才生效。
- **演出调整与检查**：在「预览编辑」里选中台词，勾选哪里不对，请导演改。需要补图时，选好要画的图，确认张数后再画，对照原版后决定是否放进草稿。「成片检查」可以勾选多处，按顺序逐一处理。
- **后台排队与灵活导出**：支持多作品排队、系统托盘后台运行、制作期间防休眠与崩溃恢复。可按单部作品、整卷或整个系列导出 `.novelive`（默认不含原文，可按需附带）。导入支持的作品包时，可选「另存独立工程」继续编辑。

### 多模型配置与用量统计

- **多供应商接入**：支持添加 OpenAI 兼容、OpenAI Responses 与 Anthropic 格式的模型供应商，拉取并测试模型，自动匹配模型信息。
- **按职务灵活分配**：既可以为制作组各职务指定模型，也能按具体制作环节单独指派。
- **本地加密与用量统计**：API Key 在本地加密保存，界面仅作掩码展示。「用量」按作品、章节、模型或职务统计调用次数、Token、缓存读取和图片数量。制作台的「全书用量」汇总单部作品的图片、已退回的候选图和各制作步骤的 Token。两处都不换算金额，实际费用以服务商为准。

## 创作工作流

```mermaid
flowchart LR
  A["导入小说原文"] --> B["选择流程预设"]
  B --> C["制作台<br/>按流程制作与确认"]
  C <--> D["制作组会话"]
  C --> E["试玩已发布章节"]
  E --> F["精修场景"]
  F --> C
  C --> G["导出 .novelive<br/>单部 / 整卷 / 系列"]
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

- [更新日志](./CHANGELOG.md)（新条目英文在前，简体中文在后）
- [作品格式](./docs/work-format.md)：`.novelive` 作品包与剧本语言

## 开源协议

本项目基于 [GNU Affero General Public License v3.0 (GNU AGPL-3.0)](./LICENSE) 开源。
