# 画风库合成录制

Committed cassette rows here are synthetic. The author (`author.ts`) drives
the real analysis step implementations against an in-process scripted
provider (`provider.ts`); it never contacts a network. Reference and sample
images are tiny sharp-rendered rectangles (`images.ts`), distinct per key so
the scripted vision model can classify by bytes. Nothing here is provider
output or evidence of model quality.

Coverage: four-step analysis order, per-step persistence, stop/resume
re-playing only unfinished steps, user-edited classification surviving
reruns, mono images excluded from style references, the export-for-work read
interface, and the deterministic banned-word describe retry. Model ids are
the `offline-*` family per `tests/fixtures/cassettes/README.md`; scenario
variants (`offline-style-visual-failing`) isolate replay keys between
scenarios whose request bytes would otherwise collapse onto one key.

Regenerate from the repository root:

```sh
pnpm exec tsx tests/fixtures/cassettes/style-library/author.ts
```

The unit tests (`tests/unit/style-library.test.ts`) only replay the committed
cassette in strict mode; missing requests fail closed.

注意：磁带键由请求字节哈希决定，任何改变请求内容的改动都会让已提交的磁带
在 strict 回放下全部失配——尤其是 `packages/creator/src/pipeline/art/` 下的
提示词组装（`drawing.ts`、`prompt.ts`、`paint.ts` 等）以及 `packages/creator/src/prompts/` 的模板。
这类改动合并后必须用上面的命令重新录制本磁带并提交，否则
`tests/unit/style-library.test.ts` 会以步骤状态 `failed`（而非 `done`）失败，
根因是抛出的 `Missing strict replay cassette: POST <hash>`。可用
`NL_REPLAY_MISSING_LOG=<路径>` 运行测试把失配键逐条写入该文件来确认。
