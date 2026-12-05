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
