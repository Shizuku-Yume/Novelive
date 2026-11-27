# Synthetic writer replay

All prose and SSE responses here are authored synthetic fixtures, not provider
recordings or evidence of model quality. The M1a preview cassette establishes
this convention; the earlier paid provider recording (`record.ts`) was removed
when the writer/review transport moved onto the agent-kernel request shapes,
which invalidated every recorded request hash.

`fixture.ts` supplies one fictional chapter and the writer/reviewer connection
settings. `author.ts` rebuilds the cassette with the replay recorder against an
in-process SSE responder only; it cannot access the network. The responder
scripts the writing pass (one NVS draft) and the fidelity-review tool loop
(source range + chapter preview reads, bible/term reads, clean submission) plus
the kernel-era structured style review. No credentials or paid model calls are
needed.

Regenerate from the repository root with:

```sh
NL_REPLAY=strict pnpm exec tsx tests/fixtures/cassettes/m1b-writer/author.ts
```

The unit tests only replay the committed cassette in strict mode. Missing
requests fail closed. Provider behavior and real-book writing quality are not
evaluated.
