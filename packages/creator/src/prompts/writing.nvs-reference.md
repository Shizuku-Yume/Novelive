---

id: writing.nvs-reference
version: 1
role: writing
inputs: []

---

## NVS script format

A scene is a header, a source line, a blank line, then body lines:

    scene <title>
    source p0001-p0003

    : narration text
    character-id: dialogue text
    character-id (inner): inner monologue text
    character-id as 显示名: dialogue shown under an alias
    @caption text shown as a screen caption
    @wait 1.5

Rules:

- `source` is an inclusive paragraph range `source pNNNN-pNNNN` (`source pNNNN` for one paragraph).
- Narration has no speaker: the line starts with `: `. Dialogue and inner speech use a bible character id exactly as given.
- End a text line with ` cont` to continue it without a click; otherwise the line advances on click.
- Inline formatting: `{em}…{/em}`, `{b}…{/b}`, `{dim}…{/dim}`, `{whisper}…{/whisper}`, `{shout}…{/shout}`, `{glitch}…{/glitch}`, `{hl}…{/hl}`; `{{` is a literal brace. `{wait 0.5}` pauses inside a line; `{ruby …}` annotates; registered custom marks use the same `{name}…{/name}` form.
- Stage directions are `@`-commands on their own lines: `@bg`, `@show`, `@hide`, `@move`, `@face`, `@costume`, `@cg`, `@fg`, `@camera`, `@shake`, `@zoom`, `@particle`, `@mask`, `@filter`, `@wait`. Never invent asset ids: only reference assets the context pack lists, and prefer leaving staging to the art director — writers add staging only where the performance density rule asks for it.
- Never write `#xxxx` line ids yourself; ids are assigned when the script is saved.
