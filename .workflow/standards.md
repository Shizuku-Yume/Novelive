# Standards

本文件优先于 `CONVENTIONS.md` 和 `STYLE.md`，保持一屏以内。

## Project

Novelive：Electron 桌面应用（Windows/macOS/Linux）。创作者导入小说（TXT、EPUB、Markdown、DOCX、PDF 五种格式），由 Novelive Agent 改编成视觉小说并导出 `.novelive` 作品包；玩家导入作品包游玩。产品与边界见 `docs/`。

## Commands

环境前提：Node 24（24.22.3）、pnpm 12（12.21.0）、Electron 45.4.1（完整锁定表见 `docs/architecture.md`「版本锁定」）。

Linux 需安装 `patchelf`（支持 `--rename-dynamic-symbols`）和 `binutils`。无图形会话时用 `xvfb-run -a` 运行 Electron。

```sh
pnpm install --frozen-lockfile
pnpm dev
pnpm typecheck
pnpm check
pnpm test:e2e --grep 'M0 desktop shell'
```

Real path: 启动 Electron 应用，把流程实际走一遍。
Evidence: `.workflow/evidence/`（本地目录，不进仓库；每个 effort 一个子目录。已关闭 effort 的旧证据在 `.workflow/archive/evidence/`；录制文件放 `tests/fixtures/`。仓库是公开的，Key、中转地址和测试用书原文不进仓库）
Gates: `pnpm typecheck`、`pnpm lint`。
Design: `DESIGN.md`（Tokens、排版、控件规格；本地文件）与「Code conventions」里的界面规则。

## Layout

- `docs/`：产品与架构文档；`DESIGN.md`：界面设计指南
- `.workflow/`：决策、术语、规格、任务（`Docs: local`，只留本地）；`archive/` 是已关闭 effort 的调研与证据，只作溯源（见 `archive/README.md`）
- `.agents/`：flow-* skill 与 `oracle`、`design-advisor`（随仓库提交）
- 代码目录见 `docs/architecture.md`「代码组织」

## Development environment

- 真实接口：地址和 Key 读环境变量 `NL_IMAGE_BASE_URL`、`NL_IMAGE_API_KEY`，文本和图片共用。开发默认模型见 `decisions.md` 2026-11-21「开发期接口和模型用所有者的中转」，其中图片模型已改为 `gpt-image-2.6-sunburst`（见 2026-11-22「补记未写明的取代关系」）。
- 花费：日常开发和测试用录制回放；调提示词用 5 到 10 章切片；整本真跑要所有者授权。全项目硬上限 20 亿（2B）tokens、500 张图，对账见 `owner-review.md`。
- 测试用书：`~/novelive-testbooks/`，所有者放入；目录不存在或为空时依赖真书的任务标 `Status: blocked`（等书），其余照常推进。

## Code conventions

- 界面必须遵守 `DESIGN.md`：颜色、间距、圆角、阴影与动效只用 Tokens；**全项目禁止系统默认滚动条**（统一 `<ScrollArea>` / `<OverlayScrollbar>`）；禁止细长 `radius-full` 文字胶囊、圆点状态指示、卡片底线滑条与输入框实线聚焦描边；播放器默认菜单与覆盖层沿用主界面 Tokens（作品配色由自定义 CSS 覆盖）。
- 播放器包不依赖创作端；界面只通过 `@novelive/creator/contract` 引用创作端的命令和事件类型。
- 「不做防御性设计」只管产品代码，不放宽上面的开发期规则。

## Branches and landing

Landing: local-merge（并行任务各用一个 worktree，本地合并到 `main`）
See CONVENTIONS §7.

Worktrees: `../Novelive-worktrees/`
Docs: local
