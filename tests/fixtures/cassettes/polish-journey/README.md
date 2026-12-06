# polish-journey cassette

Synthetic cassette family for the polish2612 gate journey e2e
(`tests/e2e/polish-journey.spec.ts`). Covers the maintainer's path end to
end: EPUB import of `tests/fixtures/source/polish-journey.ts`'s generated
book (two chapters, `&nbsp;` entities, one character illustration and one
irrelevant image), preparation through preview/synthesis/screening/
candidates, the visual workbench finalize with one costume-candidate
redraw (在这张基础上改), first-chapter production, the editor's line edit,
and the second chapter after confirm-first.

## Regenerating

```
NL_REPLAY=strict pnpm exec tsx tests/fixtures/cassettes/polish-journey/author.ts
```

The author is fully synthetic: every model request is answered by the
fixture responder (no network, no real provider), and image generations hit
the m1b-art cassette where prompts byte-match (`reuseRecorded` falls
through to a fresh synthetic render otherwise). The responder logic is the
m1b-gate one — the generated EPUB extracts byte-identical paragraphs to the
m1b-gate txt fixture, so digest/synthesis/writing/review keys align.

## Status

The cassette is complete: the committed rows cover the full journey and
the spec replays green end to end. Refreshing or extending it is
maintainer-driven — run the author with `session.continue` (the same
environment as every sibling author) whenever the journey's flow or the
product prompts change, then commit the rewritten `cassette.jsonl`.
