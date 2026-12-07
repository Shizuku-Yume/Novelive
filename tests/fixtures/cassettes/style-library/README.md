# 画风库合成录制

Committed cassette rows here are synthetic. The author (`author.ts`) drives
the real three-step analysis implementations (`classify`, `describe`, `samples`)
and manual trial commands (`composeTrialPrompt`, `drawTrial`) against an
in-process scripted provider (`provider.ts`); it never contacts a network.
Reference and sample images are tiny sharp-rendered rectangles (`images.ts`),
distinct per key so the scripted vision model can classify by bytes.

Coverage: three-step analysis order (`classify` -> `describe` -> `samples`),
`cleanSprite` pass-through vs conversion routing, conversion vision review +
single redraw retry + double-fail skip, female-only fill-up design and draw,
per-step persistence, stop/resume replaying only unfinished units, user-edited
classification surviving reruns, mono exclusion, deterministic banned-word and
effect-word describe retries, and `composeTrialPrompt` / `drawTrial`.

Regenerate from the repository root:

```sh
pnpm exec tsx tests/fixtures/cassettes/style-library/author.ts
```

The unit tests (`tests/unit/style-library.test.ts`) only replay the committed
cassette in strict mode; missing requests fail closed.
