#!/usr/bin/env python3
"""workflow-core.py - `validate`, `next`, and `task` for the workflow toolkit.

Called by bin/workflow as `python3 workflow-core.py validate|next|task ...`.
Python 3.8+, standard library only. Reads task files under .workflow/tasks/
and .workflow/done/, specs under .workflow/specs/, and .workflow/decisions.md.

Metadata grammar (CONVENTIONS §2): fields are `Name: value` lines, plain,
bulleted (`- Name: value`) or bolded (`**Name:** value`); fenced code blocks
and HTML comments are ignored; indented or bulleted lines continue the
previous field (`Blocked by` joins with ", ", other fields with a space);
blank lines, headings, checklists and new fields end a continuation.
`## Check` starts a section whose lines join the same way. The first
occurrence of a field wins; later ones are duplicates.

`## Progress` carries the proof lines `Check before:`, `Check after:`,
`Check waived:` and `Review:`; the last occurrence of each line wins.
`workflow validate` and `workflow task archive` judge archives through the
same gate (see `archive_proof_problems`). Research notes live under
`.workflow/research/`; `next` lists notes with open questions.
"""

try:
    import fcntl
except ImportError:
    fcntl = None
import json
import os
import re
import stat
import subprocess
import sys
import tempfile

VERSION = "2.13.2"
KNOWN_FIELDS = {
    "task", "effort", "task type", "base commit", "base branch", "delivers", "blocked by",
    "files", "read first", "check", "covers", "question", "time box", "priority",
    "status", "integration branch", "resources", "executor",
}
TASK_TYPES = ("feature", "bugfix", "spike", "refactor")
PRIORITY_RANK = {"critical": 0, "high": 1, "normal": 2, "low": 3}
SPEC_STATUSES = ("proposed", "in progress", "done")
TASK_STATUSES = ("active", "paused", "blocked")
FINISHED_STATUSES = ("done", "completed", "archived")
SHA_RE = re.compile(r"^[0-9a-f]{7,40}$", re.IGNORECASE)
REVIEW_PASS_EXAMPLE = "`Review: pass (base 1a2b3c4, reviewer oracle)`"
DECISION_REQUIRED_FIELDS = ("Decided", "Instead of", "Because")
DECISION_FIELDS = ("Decided", "Instead of", "Because", "Decided by", "Revisit when",
                   "Supersedes", "Effort")
SLUG_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
TASK_FILE_RE = re.compile(r"^([0-9]+)-.+\.md$")
FENCE_OPEN_RE = re.compile(r"^\s*(`{3,}|~{3,})(.*)$")
FENCE_CLOSE_RE = re.compile(r"^\s*(`{3,}|~{3,})\s*$")
TITLE_RE = re.compile(r"^#\s+([0-9]+):\s*(.*)$")
H2_RE = re.compile(r"^##\s+(.*)$")
CHECKLIST_RE = re.compile(r"^[-*]\s+\[[\sxX]\]")
BULLET_RE = re.compile(r"^[-*]\s+(.*)$")
BOLD_FIELD_RE = re.compile(r"^\*\*([^*]+)\*\*\s*:?\s*(.*)$")
PLAIN_FIELD_RE = re.compile(r"^([A-Za-z][A-Za-z0-9_. -]*):\s*(.*)$")
NONE_RE = re.compile(r"^none(\s*,\s*can\s+start\s+now)?$")
QUALIFIED_REF_RE = re.compile(r"^([a-z0-9]+(-[a-z0-9]+)*)/([0-9]+)$")
BARE_REF_RE = re.compile(r"^([0-9]+)$")
EFFORT_PREFIX_REF_RE = re.compile(r"^effort:([a-z0-9]+(?:-[a-z0-9]+)*)$")
SPEC_CHECK_RE = re.compile(r"^[-*]\s+\*\*([A-Za-z][A-Za-z0-9_-]*[0-9])\.\*\*")
UNTICKED_RE = re.compile(r"^[-*]\s+\[ \]\s*(.*)$")
ACCEPTED_RE = re.compile(r"^\s*(?:[-*]\s+)?(?:\*\*Accepted:\*\*|Accepted:|\*\*Accepted\*\*:)[ \t]+\S")
REOPENED_RE = re.compile(r"^\s*##\s+Reopened(?:\b.*)?$", re.IGNORECASE)
CHECK_TEMP_OUT_RE = re.compile(r"(?:\btee(?:\s+-a)?\s+|[12&]*>>?\s*)['\"]?/(?:var/)?tmp/")
SELF_REVIEW_RE = re.compile(r"\bself[- ]?review(?:ed|ing)?\b|自审|自我审查", re.IGNORECASE)
STANDARDS_PLACEHOLDER_RE = re.compile(
    r"<TODO:[^>]+>|<(install|run|test|typecheck|lint) command>|<direct \| local-merge \| pr>"
)

# Docs mode (CONVENTIONS, standards.md): `Docs: local` keeps the docs set —
# everything under .workflow/ outside the shared set below — on disk only,
# never committed. Absent, unknown, or a `<...>` placeholder value means
# tracked, today's behaviour.
SHARED_WORKFLOW_FILES = (
    "CONVENTIONS.md", "STYLE.md", "standards.md",
    ".gitignore", ".workflow-version",
)
SHARED_WORKFLOW_DIRS = ("bin",)


def shared_workflow_relset():
    """Repo-relative paths of the always-committed set under .workflow/."""
    rels = []
    for name in SHARED_WORKFLOW_DIRS:
        rels.append(".workflow/%s" % name)
    for name in SHARED_WORKFLOW_FILES:
        rels.append(".workflow/%s" % name)
    return rels


def effort_tracked_rels(root):
    """Repo-relative paths effort branches track under .workflow/.

    A `.workflow/<effort>.workflow-managed` file (one repo-relative path per
    line, `#` comments allowed) names non-shared docs — specs, research,
    tasks and their `done/` archives — that an effort branch carries in git
    even under `Docs: local`. The track list itself is always commitable.
    """
    out = set()
    wf = os.path.join(root, ".workflow")
    try:
        names = os.listdir(wf)
    except OSError:
        return out
    for name in names:
        if not name.endswith(".workflow-managed") or name.startswith("."):
            continue
        try:
            lines = read_lines(os.path.join(wf, name))
        except OSError:
            continue
        for line in lines:
            entry = line.strip()
            if not entry or entry.startswith("#"):
                continue
            entry = entry.replace(os.sep, "/").lstrip("/")
            if entry.startswith(".workflow/"):
                out.add(entry)
    return out


def effort_track_path(root, rel):
    """True when a repo-relative path is an effort track list or on one."""
    rel = rel.replace(os.sep, "/").lstrip("/")
    base = os.path.basename(rel)
    if (base.endswith(".workflow-managed") and not base.startswith(".")
            and os.path.dirname(rel) == ".workflow"):
        return True
    return rel in effort_tracked_rels(root)


def is_shared_workflow_path(rel):
    """True when a repo-relative .workflow/ path is in the always-committed set."""
    rel = rel.replace(os.sep, "/").lstrip("/")
    if not rel.startswith(".workflow"):
        return False
    if rel == ".workflow":
        return False
    rest = rel[len(".workflow/"):] if rel.startswith(".workflow/") else ""
    if not rest:
        return False
    top = rest.split("/", 1)[0]
    if top in SHARED_WORKFLOW_DIRS:
        return True
    if rest in SHARED_WORKFLOW_FILES:
        return True
    if top.startswith(".") and top.endswith(".workflow-managed") and "/" not in rest:
        return True
    return False


def standards_value(lines, key):
    """First `<key>: <value>` line of standards.md content, or '' when absent."""
    pattern = re.compile(r"^" + re.escape(key) + r"\s*:\s*(.*)$", re.IGNORECASE)
    for line in lines:
        m = pattern.match(line.strip())
        if m:
            return m.group(1).strip()
    return ""


def docs_mode(wf):
    """'local' or 'tracked' from .workflow/standards.md's `Docs:` line."""
    path = os.path.join(wf, "standards.md")
    if not os.path.isfile(path):
        return "tracked"
    try:
        lines = read_lines(path)
    except OSError:
        return "tracked"
    value = standards_value(lines, "Docs")
    if not value:
        return "tracked"
    if value.startswith("<"):
        return "tracked"
    return "local" if value.strip().lower() == "local" else "tracked"


def main_workflow_dir(root):
    """The main checkout's .workflow/ when run inside a linked worktree.

    A linked worktree's .git is a file pointing at <common>/worktrees/<name>;
    the main checkout shares the common git dir. Returns None outside a linked
    worktree or when the layout does not resolve back to .workflow/.
    """
    common = (git_out(root, "rev-parse", "--git-common-dir") or "").strip()
    if not common:
        return None
    if not os.path.isabs(common):
        common = os.path.normpath(os.path.join(root, common))
    common = os.path.realpath(common)
    root_real = os.path.realpath(root)
    if os.path.realpath(os.path.join(common, os.pardir)) == root_real:
        return None
    wf = os.path.join(os.path.dirname(common), ".workflow")
    return wf if os.path.isdir(wf) else None


def share_local_docs(root):
    """Symlink the main checkout's local docs into a linked worktree.

    In Docs: local mode a linked worktree shares the main checkout's docs: for
    every top-level entry of the main .workflow/ that is outside the shared
    set and missing here, create one symlink inside this worktree's
    .workflow/. A real file or directory already present is never replaced,
    and worktrees/ is never linked.
    """
    wf = os.path.join(root, ".workflow")
    if not os.path.isdir(wf):
        return
    if docs_mode(wf) != "local":
        return
    main_wf = main_workflow_dir(root)
    if not main_wf or os.path.realpath(main_wf) == os.path.realpath(wf):
        return
    try:
        entries = sorted(os.listdir(main_wf))
    except OSError:
        return
    for name in entries:
        if name in SHARED_WORKFLOW_DIRS or name in SHARED_WORKFLOW_FILES:
            continue
        if name == "worktrees":
            continue
        src = os.path.join(main_wf, name)
        dst = os.path.join(wf, name)
        if os.path.lexists(dst):
            continue
        try:
            os.symlink(src, dst)
        except OSError:
            pass


def docs_allowed_roots(root):
    """Roots under which workflow docs may resolve: this tree, plus the main
    checkout's .workflow/ in local mode — and nothing wider, so a symlink into
    the main checkout's code or shared files never passes path-safety."""
    roots = [os.path.realpath(root)]
    wf = os.path.join(root, ".workflow")
    if docs_mode(wf) != "local":
        return roots
    main_wf = main_workflow_dir(root)
    if main_wf:
        extra = os.path.realpath(main_wf)
        if extra not in roots:
            roots.append(extra)
    return roots

# ---------------------------------------------------------------- helpers

def project_root():
    try:
        out = subprocess.run(["git", "rev-parse", "--show-toplevel"],
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                             universal_newlines=True, check=False)
        if out.returncode == 0 and out.stdout.strip():
            return out.stdout.strip()
    except OSError:
        pass

    return os.getcwd()


def resolve_commit(root, ref):
    """True when ref resolves to an existing commit object."""
    ready, _ = git_result(root, "rev-parse", "--verify", "--quiet",
                          "--end-of-options", ref + "^{commit}")
    return ready


def collapse_issues(issues):
    """Collapse repeated identical warnings into one line with a count."""
    counts = {}
    out = []
    for item in issues:
        if item["severity"] != "WARNING":
            out.append(item)
            continue
        key = (item["severity"], item["file"], item["line"], item["message"], item["suggestion"])
        if key in counts:
            idx = counts[key]
            out[idx]["count"] = out[idx].get("count", 1) + 1
        else:
            counts[key] = len(out)
            out.append(dict(item))
    return out


REVIEW_BASE_RE = re.compile(r"\bbase\s+([0-9a-f]{7,40})(?![0-9a-f])", re.IGNORECASE)
REVIEW_BASE_LOOSE_RE = re.compile(r"\bbase\s+(\S+?)[,)\s]", re.IGNORECASE)


def review_base_problems(value, lineno, root=None):
    """[(line, message, fix)] for a malformed or non-commit `base <sha>` in a Review line."""
    problems = []
    m = REVIEW_BASE_RE.search(value)
    if m:
        sha = m.group(1)
    else:
        loose = REVIEW_BASE_LOOSE_RE.search(value)
        if loose:
            token = loose.group(1).rstrip(",.;:)")
            if not SHA_RE.match(token):
                problems.append((lineno,
                                 "Review cites base '%s', which is not a 7-40 hex commit id" % token,
                                 "Record the commit the review ran on, 7-40 hex chars, e.g. %s."
                                 % REVIEW_PASS_EXAMPLE))
                return problems
            sha = token
        else:
            return problems
    if root is not None and not resolve_commit(root, sha):
        problems.append((lineno,
                         "Review base commit '%s' does not resolve to a commit" % sha,
                         "Record the commit the review actually ran on; it must exist in this repository."))
    return problems




def read_lines(path):
    """Lines of a file with the newline and one trailing CR removed."""
    with open(path, "r", encoding="utf-8", errors="replace", newline="") as fh:
        text = fh.read()
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    return [line[:-1] if line.endswith("\r") else line for line in lines]


def norm_number(value):
    stripped = value.lstrip("0")
    return stripped if stripped else "0"


def task_ref(effort, number):
    return "%s/%02d" % (effort, int(number))


def is_safe_path(path, root):
    """True if path resolves within root (or, in local docs mode, within the
    main checkout's .workflow/ docs area that this worktree shares). A path
    that belongs to the shared, committed set (bin/, CONVENTIONS.md, ...) is
    never accepted outside this tree."""
    try:
        real_path = os.path.realpath(path)
        local_root = os.path.realpath(root)
        in_local_tree = False
        try:
            in_local_tree = os.path.commonpath([local_root, real_path]) == local_root
        except (ValueError, OSError):
            in_local_tree = False
        if in_local_tree:
            return True
        # Outside this tree: allowed only into the main checkout's .workflow/
        # and only for local-docs entries, never the shared set.
        rel_parts = os.path.relpath(real_path, local_root)
        for base in docs_allowed_roots(root)[1:]:
            try:
                if os.path.commonpath([base, real_path]) != base:
                    continue
            except (ValueError, OSError):
                continue
            rel_inside = os.path.relpath(real_path, base).replace(os.sep, "/")
            top = rel_inside.split("/", 1)[0]
            if top in SHARED_WORKFLOW_DIRS or rel_inside in SHARED_WORKFLOW_FILES:
                return False
            if top.startswith(".") and top.endswith(".workflow-managed") and "/" not in rel_inside:
                return False
            return True
        return False
    except (ValueError, OSError):
        return False


def is_subpath(path, base):
    """True if canonical path resolves strictly within canonical base directory.
    When path is itself a symlink (a local-mode worktree docs share), it is
    accepted if its target resolves inside the same project layout — i.e. the
    real path sits under the base's parent's tree in either checkout."""
    try:
        real_base = os.path.realpath(base)
        real_path = os.path.realpath(path)
        if real_base == real_path:
            return False
        try:
            if os.path.commonpath([real_base, real_path]) == real_base:
                return True
        except (ValueError, OSError):
            pass
        # Local docs mode: `path` may be the worktree symlink into the main
        # checkout's .workflow. Accept it when the real path sits inside the
        # main checkout's copy of the same .workflow subtree.
        if os.path.islink(path):
            wf_tail = os.sep + ".workflow" + os.sep
            if wf_tail in real_base + os.sep or real_base.endswith(os.sep + ".workflow"):
                main_wf = main_workflow_dir(os.path.dirname(real_base.rstrip(os.sep)) if real_base.endswith(".workflow") else real_base)
                if main_wf:
                    # Map base under the local .workflow onto the main one.
                    local_wf = real_base[:real_base.index(".workflow") + len(".workflow")] if ".workflow" in real_base else None
                    if local_wf and real_base.startswith(local_wf):
                        rel = os.path.relpath(real_base, local_wf)
                        main_base = os.path.realpath(os.path.join(main_wf, rel)) if rel != "." else os.path.realpath(main_wf)
                        try:
                            if os.path.commonpath([main_base, real_path]) == main_base or real_path == main_base:
                                return True
                        except (ValueError, OSError):
                            pass
        if os.path.islink(base):
            target = os.path.realpath(base)
            try:
                if os.path.commonpath([target, real_path]) == target:
                    return True
            except (ValueError, OSError):
                return False
        return False
    except (ValueError, OSError):
        return False

def is_lexical_subpath(path, base):
    """True if normalized path is strictly within normalized base directory without resolving symlinks."""
    try:
        norm_base = os.path.abspath(base)
        norm_path = os.path.abspath(path)
        if norm_base == norm_path:
            return False
        common = os.path.commonpath([norm_base, norm_path])
        return common == norm_base
    except (ValueError, OSError):
        return False


def task_files(directory, root=None):
    """Every Markdown file under a task directory, at any depth, sorted."""
    found = []
    if not os.path.isdir(directory):
        return found
    if root is None:
        root = project_root()
    for base, dirs, files in os.walk(directory, followlinks=False):
        for name in files:
            if name.endswith(".md"):
                full = os.path.join(base, name)
                if os.path.islink(full) and not is_safe_path(full, root):
                    continue
                found.append(full)
        for name in dirs:
            full = os.path.join(base, name)
            if os.path.islink(full) and name.endswith(".md") and os.path.isfile(full):
                if not is_safe_path(full, root):
                    continue
                found.append(full)
    return sorted(found, key=lambda p: p.encode("utf-8", "surrogateescape"))


def dir_effort(base, path):
    rel = os.path.relpath(path, base).replace(os.sep, "/")
    return rel.split("/", 1)[0] if "/" in rel else ""


def strip_comments(line, in_comment):
    """Remove HTML comment text; returns (line, in_comment)."""
    while True:
        if in_comment:
            if "-->" in line:
                line = line.split("-->", 1)[1]
                in_comment = False
            else:
                return "", True
        elif "<!--" in line:
            before, after = line.split("<!--", 1)
            if "-->" in after:
                line = before + after.split("-->", 1)[1]
            else:
                return before, True
        else:
            return line, False


def split_text(text):
    """Lines of git output, split like read_lines (no trailing newline, no CR)."""
    lines = text.split("\n")
    if lines and lines[-1] == "":
        lines.pop()
    return [line[:-1] if line.endswith("\r") else line for line in lines]


def git_result(root, *args):
    """(ok, stdout) of a git command run in root."""
    try:
        proc = subprocess.run(["git", "-C", root] + list(args), stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, universal_newlines=True)
    except OSError:
        return False, ""
    return proc.returncode == 0, proc.stdout


def next_fence_state(fence, line):
    """Updated fence `(char, length)` or `None`, plus True if `line` is a fence delimiter."""
    if fence is not None:
        m = FENCE_CLOSE_RE.match(line)
        if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= fence[1]:
            return None, True
        return fence, False
    m = FENCE_OPEN_RE.match(line)
    if m:
        delim, info = m.group(1), m.group(2)
        if delim[0] != "`" or "`" not in info:
            return (delim[0], len(delim)), True
    return None, False


def visible_lines(lines):
    """(lineno, line) outside fenced code blocks and HTML comments."""
    shown = []
    fence = None
    in_comment = False
    for lineno, line in enumerate(lines, 1):
        if fence is not None:
            fence, _ = next_fence_state(fence, line)
            continue
        was_comment = in_comment
        line, in_comment = strip_comments(line, in_comment)
        if (was_comment or in_comment) and not line.strip():
            continue
        fence, is_delim = next_fence_state(None, line)
        if is_delim:
            continue
        shown.append((lineno, line))
    return shown

def section_has_content(shown, heading):
    """True when a `## heading` section has at least one non-heading text line."""
    inside = False
    for _, line in shown:
        text = line.strip()
        m = H2_RE.match(text)
        if m:
            inside = m.group(1).strip().rstrip(":").strip().lower() == heading
            continue
        if text.startswith("#"):
            continue
        if inside and text:
            return True
    return False

REVIEW_OUTCOMES = ("pass", "blocked", "skipped", "waived")
NO_RESULT_WORDS = ("n/a", "na", "none", "todo", "tbd", "pending", "skip", "skipped",
                   "not run", "not executed", "waived", "deferred", "未运行", "未执行", "跳过")
TEMP_PATH_RE = re.compile(r"(?<![\w.~-])/(?:var/)?tmp/")


def progress_proofs(shown):
    """The proof lines of `## Progress`, parsed outside fences and comments.

    Returns a dict keyed by `check after`, `check waived` and `review`, each
    `{"line": int, "value": str}` or `None` when absent. The last occurrence of
    each line wins; indented or bulleted lines continue the previous one.
    """
    proofs = {"check after": None, "check waived": None, "review": None}
    in_progress = False
    current = None
    for lineno, line in shown:
        raw = line
        text = line.strip()
        m = H2_RE.match(text)
        if m:
            heading = m.group(1).strip().rstrip(":").strip().lower()
            in_progress = heading == "progress"
            current = None
            continue
        if not in_progress:
            continue
        if text.startswith("#") or not text or CHECKLIST_RE.match(text):
            current = None
            continue
        clean = text
        bm = BULLET_RE.match(clean)
        if bm:
            clean = bm.group(1).strip()
        fm = BOLD_FIELD_RE.match(clean) or PLAIN_FIELD_RE.match(clean)
        if fm:
            key = fm.group(1).lower().rstrip(":").strip()
            if key in proofs:
                proofs[key] = {"line": lineno, "value": fm.group(2).strip()}
                current = key
            else:
                current = None
            continue
        if current and (raw[:1].isspace() or BULLET_RE.match(text)):
            value = proofs[current]["value"]
            proofs[current]["value"] = (value + " " + text) if value else text
            continue
        current = None
    return proofs


def review_outcome(value):
    """(outcome, detail) of a Review value; the outcome is its first word, lower-cased."""
    text = value.strip()
    if not text:
        return "", ""
    word = text.split()[0]
    outcome = word.lower().rstrip(",.;:—-")
    detail = text[len(word):].strip().lstrip(",.;:—-").strip()
    return outcome, detail


def no_result_value(value):
    """True when a Check after value starts with a no-result word (CONVENTIONS §2).

    Leading backticks, `*` and spaces are stripped first; the comparison is
    case-insensitive and literal, so `pending` and `pending-free` both count.
    """
    text = value.strip().lstrip("`* \t").strip().lower()
    for word in NO_RESULT_WORDS:
        if text.startswith(word):
            return True
    return False


LEDGER_NAME = ".ledger"


def ledger_path(wf):
    return os.path.join(wf, "done", LEDGER_NAME)


def ledger_file_hash(path):
    """Stable content hash for one archived task file."""
    import hashlib
    try:
        with open(path, "rb") as fh:
            return hashlib.sha256(fh.read()).hexdigest()[:16]
    except OSError:
        return ""


def read_ledger(wf):
    """{repo-relative done path: hash} recorded in .workflow/done/.ledger."""
    entries = {}
    path = ledger_path(wf)
    if not os.path.isfile(path):
        return entries
    try:
        for line in read_lines(path):
            parts = line.split(None, 1)
            if len(parts) == 2 and parts[1].strip():
                entries[parts[1].strip()] = parts[0].strip()
    except OSError:
        pass
    return entries


def ledger_record(root, wf, rel_path):
    """Append one archive to the ledger (idempotent per path+content)."""
    entries = read_ledger(wf)
    full = os.path.join(root, rel_path)
    digest = ledger_file_hash(full)
    if entries.get(rel_path) == digest:
        return
    entries[rel_path] = digest
    lines = ["%s %s" % (entries[key], key) for key in sorted(entries)]
    content = "\n".join(lines) + "\n"
    replace_file_atomically(ledger_path(wf), content)


def seed_ledger_if_empty(wf, root):
    """Grandfather done/ files already present when local mode starts.

    The ledger stands in for HEAD in local mode, so archives that predate the
    switch are seeded exactly like HEAD-committed ones in tracked mode: never
    re-judged without --audit.
    """
    entries = read_ledger(wf)
    if entries:
        return 0
    done_dir = os.path.join(wf, "done")
    seeded = 0
    for path in task_files(done_dir, root=root):
        rel = os.path.relpath(path, root).replace(os.sep, "/")
        entries[rel] = ledger_file_hash(path)
        seeded += 1
    if not seeded:
        return 0
    lines = ["%s %s" % (entries[key], key) for key in sorted(entries)]
    content = "\n".join(lines) + "\n"
    replace_file_atomically(ledger_path(wf), content)
    return seeded


def archive_proof_problems(shown, meta, spike=False):
    """[(line, message, fix)] for the archive gate in CONVENTIONS §2.

    Shared by `workflow validate` and `workflow task archive`, so the two cannot
    drift. Rules 1, 2, 3-6 and 8 live here, in that order; rule 9 (a Status
    under done/) is validate-only. A spike answers only rules 1, 2 and 8.
    """
    problems = []
    unticked_fix = ("Tick it if it is done; otherwise finish it, or delete it "
                    "and say in ## Progress why it no longer applies.")
    for lineno, line in shown:
        m = UNTICKED_RE.match(line.strip())
        if m:
            item = m.group(1).strip()
            if len(item) > 60:
                item = item[:57] + "..."
            problems.append((lineno, "archived with an unticked item: %s" % item, unticked_fix))
    if spike:
        if not section_has_content(shown, "findings"):
            problems.append((1, "spike archived without ## Findings",
                             "Record what the spike found under ## Findings."))
    else:
        proofs = progress_proofs(shown)
        after, waived, review = proofs["check after"], proofs["check waived"], proofs["review"]
        after_value = after["value"] if after else ""
        if not after_value and not (waived and waived["value"]):
            line = after["line"] if after else (waived["line"] if waived else 1)
            problems.append((line, "archived without a Check after or Check waived record",
                             "Run the Check on the final code and record its result in ## "
                             "Progress, e.g. `Check after: 42 passed`, or record "
                             "`Check waived: <reason>` if the user waived it."))
        if after_value:
            if no_result_value(after_value):
                problems.append((after["line"], "Check after records no result",
                                 "Run the Check and record its result, e.g. `Check after: "
                                 "42 passed`, or record `Check waived: <reason>` if the user waived it."))
            if TEMP_PATH_RE.search(after_value):
                problems.append((after["line"], "Check after cites a temporary path",
                                 "Move the receipt under the Evidence directory named in "
                                 "standards.md, or drop the citation."))
        if review is None or not review["value"].strip():
            line = review["line"] if review else 1
            problems.append((line, "archived without a Review record",
                             "Run flow-verify and record %s, or "
                             "`Review: skipped — <agent tried>: <error>`." % REVIEW_PASS_EXAMPLE))
        else:
            outcome, detail = review_outcome(review["value"])
            if outcome == "pass":
                if not detail:
                    problems.append((review["line"],
                                     "Review: pass needs a base commit or reviewer detail",
                                     "Record the canonical pass line %s." % REVIEW_PASS_EXAMPLE))
                elif SELF_REVIEW_RE.search(detail):
                    problems.append((review["line"],
                                     "self-review does not satisfy Review: pass",
                                     "Run flow-verify in a fresh context and record %s, or "
                                     "`Review: skipped — <agent tried>: <error>` if no fresh reviewer can run."
                                     % REVIEW_PASS_EXAMPLE))
            elif outcome == "blocked":
                problems.append((review["line"], "archived with Review: blocked",
                                 "Fix the findings and re-review, record the user's waiver as "
                                 "`Review: waived — <finding>; user, <YYYY-MM-DD>`, or keep the "
                                 "task open with `Status: blocked` and a ## Blocked section "
                                 "(flow-break amend) instead of archiving."))
            elif outcome in ("skipped", "waived") and not detail:
                problems.append((review["line"], "Review: %s needs a reason" % outcome,
                                 "Add the reason after the outcome, e.g. "
                                 "`Review: skipped — <agent tried>: <error>`."))
            elif outcome not in REVIEW_OUTCOMES:
                problems.append((review["line"],
                                 "invalid Review outcome '%s' in line '%s'"
                                 % (outcome, review["value"]),
                                 "Use pass, blocked, skipped, or waived, e.g. %s." % REVIEW_PASS_EXAMPLE))
    base = meta.get("base commit").strip()
    if base.startswith("<") and base.endswith(">"):
        problems.append((meta.line.get("base commit", 1),
                         "archived with a placeholder Base commit",
                         "Record the commit the work started from: workflow task start writes it."))
    return problems


class Meta(object):
    """Fields of one task or spec file."""

    def __init__(self):
        self.field = {}
        self.line = {}
        self.dups = []          # (line, name)
        self.title = ""
        self.title_number = ""

    def get(self, name, default=""):
        return self.field.get(name, default)


def read_fields(path, lines=None):
    meta = Meta()
    if lines is None:
        lines = read_lines(path)
    fence = None
    in_comment = False
    current = kind = None
    section_content = False
    title_seen = False
    sections = {}
    for lineno, line in enumerate(lines, 1):
        if fence is not None:
            fence, _ = next_fence_state(fence, line)
            continue
        line, in_comment = strip_comments(line, in_comment)
        fence, is_delim = next_fence_state(None, line)
        if is_delim:
            current = kind = None
            continue
        rawline = line
        line = line.strip()
        if not line:
            if kind and (kind == "field" or section_content):
                current = kind = None
            continue
        m = TITLE_RE.match(line)
        if m:
            if not title_seen:
                title_seen = True
                meta.title = m.group(2).strip()
                meta.title_number = norm_number(m.group(1))
            current = kind = None
            continue
        m = H2_RE.match(line)
        if m:
            heading = m.group(1).lower()
            if heading.endswith(":"):
                heading = heading[:-1]
            heading = heading.strip()
            current = kind = None
            if heading == "check":
                current, kind, section_content = heading, "section", False
            continue
        if line.startswith("#") or CHECKLIST_RE.match(line):
            current = kind = None
            continue
        clean = line
        m = BULLET_RE.match(clean)
        if m:
            clean = m.group(1)
        m = BOLD_FIELD_RE.match(clean) or PLAIN_FIELD_RE.match(clean)
        if m:
            key = m.group(1).lower()
            if key.endswith(":"):
                key = key[:-1]
            key = key.strip()
            if key in KNOWN_FIELDS:
                if key not in meta.line:
                    meta.field[key] = m.group(2).strip()
                    meta.line[key] = lineno
                    current, kind = key, "field"
                else:
                    meta.dups.append((lineno, key))
                    current, kind = None, "dup"
                continue
            current = kind = None
            continue
        if kind == "section":
            if current not in meta.line:
                old = meta.field.get(current, "")
                meta.field[current] = (old + " " + line) if old else line
            else:
                old = sections.get(current, "")
                sections[current] = (old + " " + line) if old else line
            section_content = True
            continue
        if kind in ("field", "dup") and (rawline[:1].isspace() or BULLET_RE.match(line)):
            if kind == "field":
                old = meta.field.get(current, "")
                sep = ", " if current == "blocked by" else " "
                meta.field[current] = (old + sep + clean) if old else clean
            continue
        current = kind = None
    if not meta.field.get("check") and sections.get("check"):
        meta.field["check"] = sections["check"]
    return meta


class BlockerError(Exception):
    def __init__(self, token, trailing=False):
        Exception.__init__(self, token)
        self.token = token
        self.trailing = trailing


def parse_blockers(raw, allow_bare_effort=False):
    """[(normalized ref, raw token)] for a Blocked by value; raises BlockerError."""
    raw = raw.strip()
    if NONE_RE.match(raw.lower()):
        return []
    if not raw:
        raise BlockerError("")
    if raw.endswith(","):
        raise BlockerError("", trailing=True)
    refs = []
    for token in raw.split(","):
        token = token.strip()
        m = EFFORT_PREFIX_REF_RE.match(token)
        if m:
            refs.append(("effort:" + m.group(1), token))
            continue
        m = QUALIFIED_REF_RE.match(token)
        if m:
            refs.append((m.group(1) + "/" + norm_number(m.group(3)), token))
            continue
        m = BARE_REF_RE.match(token)
        if m:
            if allow_bare_effort:
                raise BlockerError(token)
            refs.append((norm_number(m.group(1)), token))
            continue
        if allow_bare_effort and SLUG_RE.match(token):
            refs.append(("effort:" + token, token))
            continue
        raise BlockerError(token)
    return refs

def resolve_ref(ref, effort):
    if "/" in ref:
        ref_effort, number = ref.split("/", 1)
        return task_ref(ref_effort, number)
    return task_ref(effort, ref)


def colors_enabled(no_color_flag):
    return (not no_color_flag and not os.environ.get("NO_COLOR")
            and sys.stdout.isatty())


def usage_error(message, usage):
    sys.stderr.write("Error: %s\n" % message)
    if usage:
        sys.stderr.write(usage)
    return 2


# Options dropped in 2.5, answered like the removed commands in bin/workflow.
REMOVED_FLAGS = {
    "--fix": "validate --fix was removed in 2.5: CRLF line endings are read like LF, so there is nothing to repair",
    "--interactive": "next --interactive was removed in 2.5: run 'workflow next' and start a task with flow-implement <effort>/<NN>",
    "--quiet-idle": "pulse was replaced by 'workflow next --brief', which is silent when idle",
}


def parse_common(args, usage, allowed):
    """Parse shared CLI flags; returns (options, exit code or None)."""
    opts = {"format": "text", "no_color": False, "strict": False,
            "audit": False, "staged": False,
            "all": False, "brief": False, "effort": None}
    i = 0
    while i < len(args):
        arg = args[i]
        if arg in ("-h", "--help"):
            sys.stdout.write(usage)
            return opts, 0
        if arg == "--no-color":
            opts["no_color"] = True
        elif arg == "--strict" and "strict" in allowed:
            opts["strict"] = True
        elif arg == "--audit" and "audit" in allowed:
            opts["audit"] = True
        elif arg == "--staged" and "staged" in allowed:
            opts["staged"] = True
        elif arg == "--all" and "all" in allowed:
            opts["all"] = True
        elif arg == "--brief" and "brief" in allowed:
            opts["brief"] = True
        elif arg == "--effort" and "effort" in allowed:
            if i + 1 >= len(args) or not args[i + 1]:
                return opts, usage_error("--effort requires an effort slug", "")
            opts["effort"] = args[i + 1]
            i += 1
        elif arg.startswith("--effort=") and "effort" in allowed:
            opts["effort"] = arg[len("--effort="):]
            if not opts["effort"]:
                return opts, usage_error("--effort requires an effort slug", "")
        elif arg == "--format":
            if i + 1 >= len(args):
                return opts, usage_error("--format requires text or json", "")
            opts["format"] = args[i + 1]
            i += 1
        elif arg.startswith("--format="):
            opts["format"] = arg[len("--format="):]
        elif arg in REMOVED_FLAGS:
            return opts, usage_error(REMOVED_FLAGS[arg], "")
        else:
            return opts, usage_error("unknown option: %s" % arg, usage)
        i += 1
    if opts["effort"] is not None and not SLUG_RE.match(opts["effort"]):
        return opts, usage_error("invalid effort slug: %s" % opts["effort"], "")
    if opts["format"] not in ("text", "json"):
        return opts, usage_error("invalid format: %s (use text or json)" % opts["format"], "")
    if opts["brief"] and opts["format"] == "json":
        return opts, usage_error("--brief cannot be combined with --format json", "")
    return opts, None


# --------------------------------------------------------------- validate

VALIDATE_USAGE = """workflow validate - validate task files and the decision log

Usage: workflow validate [--strict] [--audit] [--staged] [--format text|json] [--no-color]
Checks required Task, Effort, Check and Blocked by fields; effort slugs;
that a task in tasks/<effort>/ says the same Effort; that the heading number
matches the filename; Status and Priority values; blockers; Base commit refs;
task-number collisions within efforts; dependency cycles; Covers IDs no spec
check defines; decision format; and that new archives carry a Check after or
Check waived with a real result, a Review line, no placeholder Base commit,
files warn instead of failing. Warns on oversized material:
standards.md past 80 lines, or a bloated ## Progress section on an open task
(fenced code block over 25 lines, or over 60 non-empty lines / 8000 characters).
  --audit        Audit historical archives and spec acceptances (omitted by default)
  --staged       Validate staged git index content instead of the working tree
  --strict       Treat warnings as errors
  --format TYPE  Output text (default) or JSON
  --no-color     Disable terminal colors
  -h, --help     Show this help
Exit: 0 = valid, 1 = warnings, 2 = errors (including usage errors).
"""


class Validator(object):
    def __init__(self, root, audit=False, staged=False):
        self.root = root
        self.audit = audit
        self.staged = staged
        self.wf = os.path.join(root, ".workflow")
        self.issues = []
        self.errors = self.warnings = 0
        self.files = []
        self.meta = {}
        self.number = {}
        self.effort = {}
        self.dir_effort = {}
        self.index = {}
        self.active = set()
        self.tasks_dir = os.path.join(self.wf, "tasks") + os.sep
        self.done_dir = os.path.join(self.wf, "done") + os.sep
        self.lines_cache = {}
        self.docs_mode = docs_mode(self.wf)

    def file_lines(self, path):
        if self.staged and self.docs_mode != "local":
            rel = self.rel(path)
            ready, text = git_result(self.root, "show", ":%s" % rel)
            if not ready:
                return None
            return split_text(text)
        if not os.path.isfile(path):
            return None
        if os.path.islink(path) and not is_safe_path(path, self.root):
            return None
        return read_lines(path)
    def rel(self, path):
        rel = os.path.relpath(path, self.root)
        return rel.replace(os.sep, "/")

    def issue(self, severity, path, line, message, suggestion):
        if severity == "ERROR":
            self.errors += 1
        else:
            self.warnings += 1
        self.issues.append({"severity": severity, "file": self.rel(path),
                            "line": int(line or 1), "message": message,
                            "suggestion": suggestion})

    def sev(self, path):
        return "WARNING" if path.startswith(self.done_dir) else "ERROR"

    def line_of(self, path, key):
        return self.meta[path].line.get(key, 1)

    def run(self):
        # An absent tasks/ is a normal state (git drops empty directories and
        # `task archive` removes emptied ones), so only .workflow itself is required.
        if self.staged:
            ready, out = git_result(self.root, "ls-files", "--cached", "--", ".workflow")
            if (not ready or not out.strip()) and not os.path.isdir(self.wf):
                self.issue("ERROR", self.wf, 1, "missing .workflow directory", "Run: workflow init")
                return
        elif not os.path.isdir(self.wf):
            self.issue("ERROR", self.wf, 1, "missing .workflow directory", "Run: workflow init")
            return
        if self.staged and self.docs_mode == "local":
            # A commit carries only the shared set, so the hook judges that alone:
            # live local docs (another task's half-written card) never block an
            # unrelated code commit. `validate`, `next`, and `task archive` still
            # judge the docs on disk.
            self.check_staged_litter()
            self.check_standards()
            return
        self.collect()
        self.check_required()
        self.check_types_and_slugs()
        self.check_layout()
        self.check_collisions()
        edges = self.check_blockers()
        self.check_spec_blockers()
        self.check_status()
        self.check_priorities()
        self.check_covers()
        self.check_bases()
        self.check_review_shas()
        self.check_files_field()
        self.check_temp_in_check()
        self.check_cycles(edges)
        self.check_new_archives()
        self.check_spec_done_with_open_tasks()
        self.check_spec_acceptance()
        self.check_decisions()
        self.check_standards()
        self.check_progress_size()
        self.check_litter()

    def collect(self):
        if self.staged and self.docs_mode != "local":
            ready, listing = git_result(self.root, "ls-files", "--stage", "--",
                                        ".workflow/tasks", ".workflow/done")
            if ready and listing:
                for line in listing.splitlines():
                    parts = line.split(None, 2)
                    if len(parts) < 3:
                        continue
                    mode = parts[0]
                    rest = parts[2].split("\t", 1)
                    if len(rest) != 2:
                        continue
                    stage_num, rel = rest[0].strip(), rest[1].strip()
                    if stage_num != "0" or not rel.endswith(".md"):
                        continue
                    if mode == "120000":
                        s_ready, s_target = git_result(self.root, "cat-file", "-p", parts[1])
                        if s_ready:
                            target = s_target.strip()
                            resolved = os.path.normpath(os.path.join(os.path.dirname(os.path.join(self.root, rel)), target))
                            if not is_safe_path(resolved, self.root):
                                continue
                    basename = os.path.basename(rel)
                    m = TASK_FILE_RE.match(basename)
                    if not m:
                        continue
                    path = os.path.join(self.root, rel)
                    self.files.append(path)
                    self.number[path] = norm_number(m.group(1))
                    rel_parts = rel.split("/")
                    sub = rel_parts[1] if len(rel_parts) >= 2 else "tasks"
                    base_dir = os.path.join(self.wf, sub)
                    self.dir_effort[path] = dir_effort(base_dir, path)
                    meta = read_fields(path, lines=self.lines(path))
                    self.meta[path] = meta
                    for lno, name in meta.dups:
                        self.issue(self.sev(path), path, lno, "duplicate %s field" % name,
                                   "Keep one %s field." % name)
                    self.effort[path] = meta.get("effort")
                    key = task_ref(self.effort[path], self.number[path])
                    self.index.setdefault(key, path)
                    if sub == "tasks":
                        self.active.add(key)
            self.files.sort(key=lambda p: p.encode("utf-8", "surrogateescape"))
            return

        self._litter = {"tasks": [], "done": []}
        for sub in ("tasks", "done"):
            directory = os.path.join(self.wf, sub)
            for path in task_files(directory, root=self.root):
                m = TASK_FILE_RE.match(os.path.basename(path))
                if not m:
                    self._litter[sub].append(path)
                    continue
                self.files.append(path)
                self.number[path] = norm_number(m.group(1))
                self.dir_effort[path] = dir_effort(directory, path)
                meta = read_fields(path, lines=self.lines(path))
                self.meta[path] = meta
                for line, name in meta.dups:
                    self.issue(self.sev(path), path, line, "duplicate %s field" % name,
                               "Keep one %s field." % name)
                self.effort[path] = meta.get("effort")
                key = task_ref(self.effort[path], self.number[path])
                self.index.setdefault(key, path)
                if sub == "tasks":
                    self.active.add(key)

    def check_staged_litter(self):
        """In local docs mode nothing under .workflow/ outside the shared set
        may be staged: the docs set lives on disk only."""
        # Judge only what this commit carries (CONVENTIONS: the hook judges the
        # staged diff, not the whole index). `ls-files` would flag local-docs paths
        # already committed in HEAD on an earlier archival commit even when the
        # current commit never touches them, making every subsequent commit fail.
        ready, listing = git_result(self.root, "diff", "--cached", "--name-only",
                                    "--diff-filter=ACMR", "HEAD", "--", ".workflow")
        if not ready or not listing:
            return
        for rel in sorted(set(listing.splitlines())):
            rel = rel.strip()
            if not rel.startswith(".workflow/"):
                continue
            if is_shared_workflow_path(rel):
                continue
            if effort_track_path(self.root, rel):
                continue
            self.issue("ERROR", os.path.join(self.root, rel), 1,
                       "staged local-docs path %s, which Docs: local keeps out of git" % rel,
                       "Unstage it: git restore --staged %s — local docs are never committed."
                       % rel)

    # Non-task .md files that legitimately live under done/ (CONVENTIONS §2).
    NON_TASK_OK = {"closeout.md"}

    def check_litter(self):
        """Non-task .md files under tasks/ or done/ are litter, collapsed to one warning."""
        for sub in ("tasks", "done"):
            paths = [p for p in (getattr(self, "_litter", {}) or {}).get(sub) or []
                     if os.path.basename(p) not in self.NON_TASK_OK]
            if not paths:
                continue
            names = ", ".join(os.path.basename(p) for p in sorted(paths)[:5])
            if len(paths) > 5:
                names += ", +%d more" % (len(paths) - 5)
            self.issue("WARNING", sorted(paths)[0], 1,
                       "%d non-task file(s) under .workflow/%s/: %s" % (len(paths), sub, names),
                       "Move them to the Evidence directory or research/.")

    def check_required(self):
        for path in self.files:
            meta = self.meta[path]
            for name in ("Task", "Effort", "Check", "Blocked by"):
                if name == "Task":
                    value = meta.title or meta.get("task")
                    line = 1 if meta.title else meta.line.get("task", 1)
                else:
                    key = name.lower()
                    value = meta.get(key)
                    line = meta.line.get(key, 1)
                if not value:
                    if name == "Task" and not meta.get("task"):
                        # Distinguish a malformed H1 from a missing one: the
                        # task title must be '# NN: Title' exactly.
                        h1 = ""
                        for raw in self.lines(path)[:5]:
                            stripped = raw.strip()
                            if stripped.startswith("# ") and not TITLE_RE.match(stripped):
                                h1 = stripped
                                break
                            if stripped and not stripped.startswith("#"):
                                break
                        if h1:
                            self.issue(self.sev(path), path, 1,
                                       "task heading '%s' does not match '# NN: Title'" % h1.lstrip("# ").strip(),
                                       "Rename the first heading to '# %s: <title>' so the number matches the filename."
                                       % os.path.basename(path).split("-", 1)[0])
                            continue
                    self.issue(self.sev(path), path, line,
                               "missing or empty required %s field" % name,
                               "Add a nonempty %s field (Task may be '# NN: title'; "
                               "Check may be a section)." % name)

    def check_types_and_slugs(self):
        for path in self.files:
            value = self.meta[path].get("task type")
            if value and value not in TASK_TYPES:
                self.issue(self.sev(path), path, self.line_of(path, "task type"),
                           "invalid Task type '%s'" % value,
                           "Use feature, bugfix, spike, or refactor.")
            effort = self.effort[path]
            if effort and not SLUG_RE.match(effort):
                self.issue(self.sev(path), path, self.line_of(path, "effort"),
                           "invalid effort slug '%s'" % effort,
                           "Use lowercase letters, digits and hyphens.")

    def check_layout(self):
        for path in self.files:
            directory, effort = self.dir_effort[path], self.effort[path]
            if directory and effort and directory != effort:
                self.issue(self.sev(path), path, self.line_of(path, "effort"),
                           "task is under %s/ but its Effort is '%s'" % (directory, effort),
                           "Move it to the %s/ directory or correct the Effort field." % effort)
            title_number = self.meta[path].title_number
            if title_number and title_number != self.number[path]:
                self.issue(self.sev(path), path, 1,
                           "heading number %s does not match filename number %s"
                           % (title_number, self.number[path]),
                           "Make the '# NN:' heading and the filename use the same number.")

    def check_collisions(self):
        seen = {}
        for path in self.files:
            key = task_ref(self.effort[path], self.number[path])
            if key in seen:
                self.issue("ERROR", path, 1,
                           "task-number collision: %s also occurs in %s" % (key, self.rel(seen[key])),
                           "Renumber one task and update its blocker references.")
            else:
                seen[key] = path

    def known_efforts(self):
        known = set(effort for effort, _, _ in self.specs() if SLUG_RE.match(effort))
        for val in self.effort.values():
            if val and SLUG_RE.match(val):
                known.add(val)
        for val in self.dir_effort.values():
            if val and SLUG_RE.match(val):
                known.add(val)
        return known

    def check_blockers(self):
        edges = {}
        known = self.known_efforts()
        suggestion = "Use NN, effort/NN, or effort:<slug>, comma-separated, or None."
        for path in self.files:
            blocked = self.meta[path].get("blocked by")
            if not blocked:
                continue
            line = self.line_of(path, "blocked by")
            key = task_ref(self.effort[path], self.number[path])
            try:
                refs = parse_blockers(blocked)
            except BlockerError as exc:
                if exc.trailing:
                    self.issue(self.sev(path), path, line, "malformed blocker: trailing comma", suggestion)
                else:
                    self.issue(self.sev(path), path, line, "malformed blocker '%s'" % exc.token, suggestion)
                continue
            for ref, raw in refs:
                if ref.startswith("effort:"):
                    slug = ref[len("effort:"):]
                    if slug == self.effort[path]:
                        self.issue("ERROR", path, line,
                                   "task cannot be blocked by its own effort '%s'" % slug,
                                   "Remove the self-effort blocker or reference a specific task number.")
                    elif slug not in known:
                        self.issue(self.sev(path), path, line,
                                   "orphaned effort blocker '%s'" % raw,
                                   "Create specs/%s.md or tasks/%s/, or correct the Blocked by reference." % (slug, slug))
                    continue
                target = resolve_ref(ref, self.effort[path])
                if target not in self.index:
                    self.issue(self.sev(path), path, line, "orphaned blocker '%s'" % raw,
                               "Create task %s or correct the Blocked by reference." % target)
                elif key in self.active and target in self.active:
                    edges.setdefault(key, []).append(target)
        return edges

    def check_spec_blockers(self):
        specs = self.specs()
        known = self.known_efforts()
        spec_by_effort = {effort: (path, meta) for effort, path, meta in specs}
        spec_edges = {}
        suggestion = "Use <effort>, effort:<effort>, or <effort>/<NN>, comma-separated, or None."
        for effort, path, meta in specs:
            blocked = meta.get("blocked by")
            if not blocked:
                continue
            line = meta.line.get("blocked by", 1)
            status = meta.get("status", "").strip().lower()
            try:
                refs = parse_blockers(blocked, allow_bare_effort=True)
            except BlockerError as exc:
                if exc.trailing:
                    self.issue("ERROR", path, line, "malformed blocker: trailing comma", suggestion)
                else:
                    self.issue("ERROR", path, line, "malformed blocker '%s'" % exc.token, suggestion)
                continue
            for ref, raw in refs:
                if ref.startswith("effort:"):
                    slug = ref[len("effort:"):]
                    if slug == effort:
                        self.issue("ERROR", path, line,
                                   "spec cannot be blocked by its own effort '%s'" % slug,
                                   "Remove the self-effort blocker.")
                    elif slug not in known:
                        self.issue("ERROR", path, line,
                                   "orphaned effort blocker '%s'" % raw,
                                   "Create specs/%s.md or tasks/%s/, or correct the Blocked by reference." % (slug, slug))
                    elif status != "done":
                        up_meta = spec_by_effort.get(slug, (None, None))[1]
                        if up_meta is None or up_meta.get("status", "").strip().lower() != "done":
                            spec_edges.setdefault(effort, []).append(slug)
                else:
                    ref_effort, num = ref.split("/", 1)
                    target = task_ref(ref_effort, num)
                    if ref_effort == effort:
                        self.issue("ERROR", path, line,
                                   "spec cannot be blocked by its own task '%s'" % target,
                                   "Remove the self-effort task blocker.")
                    elif target not in self.index:
                        self.issue("ERROR", path, line,
                                   "orphaned blocker '%s'" % raw,
                                   "Create task %s or correct the Blocked by reference." % target)
                    elif status != "done" and target in self.active:
                        up_meta = spec_by_effort.get(ref_effort, (None, None))[1]
                        if up_meta is None or up_meta.get("status", "").strip().lower() != "done":
                            spec_edges.setdefault(effort, []).append(ref_effort)
        state = {}

        def visit_spec(node, trail):
            state[node] = 1
            for target in spec_edges.get(node, ()):
                st = state.get(target, 0)
                if st == 1:
                    s_path, s_meta = spec_by_effort[node]
                    self.issue("ERROR", s_path, s_meta.line.get("blocked by", 1),
                               "circular spec dependency: %s -> %s" % (" -> ".join(trail), target),
                               "Remove or change one blocker in the cycle.")
                elif st == 0 and target in spec_by_effort:
                    visit_spec(target, trail + [target])
            state[node] = 2

        for effort in sorted(spec_edges):
            if state.get(effort, 0) == 0:
                visit_spec(effort, [effort])
    def check_covers(self):
        """Covers must name check IDs the effort's spec defines.

        Silent when the effort has no spec or the spec lists no IDs, so a project
        that writes its checks differently is never nagged.
        """
        cache = {}
        for path in self.files:
            covers = self.meta[path].get("covers")
            effort = self.effort[path]
            if not covers or not effort:
                continue
            if effort not in cache:
                cache[effort] = spec_check_ids(self.wf, effort)
            known = cache[effort]
            if not known:
                continue
            line = self.line_of(path, "covers")
            for token in covers.split(","):
                token = token.strip().strip(".")
                if token and token not in known:
                    self.issue(self.sev(path), path, line,
                               "Covers names '%s', which specs/%s.md does not define"
                               % (token, effort),
                               "Use one of: %s, or add the check to the spec."
                               % ", ".join(sorted(known)))

    def check_files_field(self):
        """Warn when an active non-spike task sets `Files:` to prose with no paths."""
        for path in self.files:
            if not path.startswith(self.tasks_dir):
                continue
            raw = self.meta[path].get("files", "").strip()
            if not raw or FILES_NONE_RE.match(raw) or re.fullmatch(r"<[^<>]+>", raw):
                continue
            if self.meta[path].get("task type", "").strip().lower() == "spike":
                continue
            if not parse_task_files_field(self.root, raw):
                self.issue("WARNING", path, self.line_of(path, "files"),
                           "Files field lists no recognizable paths",
                           "List repo-relative file or directory paths (comma- or space-separated), or omit Files.")


    def check_status(self):
        """A Status value decides whether `next` offers a task as ready.

        An unrecognized one is worse than a missing field: the task is silently
        treated as not started, so a half-finished task gets handed out again.
        """
        for path in self.files:
            value = self.meta[path].get("status").lower()
            if not value:
                continue
            line = self.line_of(path, "status")
            if value in TASK_STATUSES:
                continue
            if value in FINISHED_STATUSES:
                self.issue(self.sev(path), path, line,
                           "Status '%s' on a task file; only flow-implement archives a task"
                           % value,
                           "Move it to done/<effort>/ and drop the Status field.")
            else:
                self.issue(self.sev(path), path, line,
                           "invalid Status '%s'" % value,
                           "Use one of: %s (or drop the field for a drafted task)."
                           % ", ".join(TASK_STATUSES))

    def check_priorities(self):
        """The spec header's Priority is what `next` ranks by, and Status tracks lifecycle.

        A typo in Priority silently falls back to normal, so the effort loses its place
        in the queue without a word. A task-level Priority does nothing at all.
        """
        specs = {}
        for path in self.files:
            value = self.meta[path].get("priority")
            if value:
                self.issue(self.sev(path), path, self.line_of(path, "priority"),
                           "Priority on a task file, which nothing ranks by",
                           "Set Priority in specs/%s.md instead."
                           % (self.effort[path] or "<effort>"))
            effort = self.effort[path]
            if effort and effort not in specs:
                specs[effort] = True
        specs_dir = os.path.join(self.wf, "specs")
        if os.path.isdir(specs_dir):
            for name in sorted(os.listdir(specs_dir)):
                if name.endswith(".md"):
                    specs[name[:-3]] = True
        for effort in sorted(specs):
            path = os.path.join(self.wf, "specs", effort + ".md")
            if not os.path.isfile(path):
                continue
            meta = read_fields(path)
            value = meta.get("priority", "").lower()
            if value and value not in PRIORITY_RANK:
                self.issue("WARNING", path, meta.line.get("priority", 1),
                           "invalid Priority '%s'" % value,
                           "Use one of: %s. An unknown value ranks as normal."
                           % ", ".join(sorted(PRIORITY_RANK)))
            status = meta.get("status", "").lower()
            if status and status not in SPEC_STATUSES:
                self.issue("WARNING", path, meta.line.get("status", 1),
                           "invalid spec Status '%s'" % status,
                           "Use one of: %s." % ", ".join(SPEC_STATUSES))

    def check_bases(self):
        commits, branches = {}, {}
        for path in self.files:
            in_done = path.startswith(self.done_dir)
            if in_done and not self.audit:
                # A Base commit that no longer resolves under done/ is noise on
                # history (same rule as Base branch): only --audit re-checks it.
                continue
            value = self.meta[path].get("base commit").strip()
            if value and value != "<commit-sha>":
                commits.setdefault(value, []).append(path)
            if path.startswith(self.tasks_dir):
                branch = self.meta[path].get("base branch").strip()
                if branch and not (branch.startswith("<") and branch.endswith(">")):
                    branches.setdefault(branch, []).append(path)
        if not commits and not branches:
            return
        is_git = subprocess.run(["git", "-C", self.root, "rev-parse", "--git-dir"],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
        for value in sorted(commits):
            ok = False
            if is_git:
                ok = resolve_commit(self.root, value)
            if not ok:
                for path in commits[value]:
                    severity = "WARNING" if path.startswith(self.done_dir) else self.sev(path)
                    self.issue(severity, path, self.line_of(path, "base commit"),
                               "invalid Base commit '%s'" % value,
                               "Use an existing git commit ref, or <commit-sha> for drafts.")
        for branch in sorted(branches):
            ok = False
            if is_git:
                for candidate in (branch, "origin/" + branch):
                    if subprocess.run(["git", "-C", self.root, "rev-parse", "--verify", "--quiet",
                                       "--end-of-options", candidate + "^{commit}"],
                                      stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
                        ok = True
                        break
            if not ok:
                for path in branches[branch]:
                    self.issue(self.sev(path), path, self.line_of(path, "base branch"),
                               "invalid Base branch '%s'" % branch,
                               "Use an existing blocker branch name, or drop Base branch once rebased.")

    def check_review_shas(self):
        """`Review: pass|blocked (base <sha>)` must cite a real 7-40 hex commit.

        Malformed or unresolvable SHAs are errors on open tasks and new
        archives; under done/ they only surface (as warnings) with --audit,
        matching the Base commit noise rule.
        """
        for path in self.files:
            meta = self.meta[path]
            lines = self.lines(path)
            if not lines:
                continue
            shown = visible_lines(lines)
            review = progress_proofs(shown)["review"]
            if not review or not review["value"]:
                continue
            outcome, _ = review_outcome(review["value"])
            if outcome not in ("pass", "blocked"):
                continue
            problems = review_base_problems(review["value"], review["line"], root=self.root)
            if not problems:
                continue
            in_done = path.startswith(self.done_dir)
            for line, message, suggestion in problems:
                if in_done:
                    if not self.audit:
                        continue
                    self.issue("WARNING", path, line, message, suggestion)
                else:
                    self.issue("ERROR", path, line, message, suggestion)

    def check_cycles(self, edges):
        state = {}

        def visit(node, path):
            state[node] = 1
            for target in edges.get(node, ()):
                status = state.get(target, 0)
                if status == 1:
                    task = self.index[node]
                    self.issue("ERROR", task, self.line_of(task, "blocked by"),
                               "circular dependency: %s -> %s" % (" -> ".join(path), target),
                               "Remove or change one blocker in the cycle.")
                elif status == 0:
                    visit(target, path + [target])
            state[node] = 2

        sys.setrecursionlimit(max(1000, len(self.active) * 4 + 100))
        for node in sorted(self.active):
            if state.get(node, 0) == 0:
                visit(node, [node])

    def lines(self, path):
        if path not in self.lines_cache:
            res = self.file_lines(path)
            self.lines_cache[path] = res if res is not None else []
        return self.lines_cache[path]

    def head_exists(self):
        ready, _ = git_result(self.root, "rev-parse", "--verify", "--quiet", "HEAD^{commit}")
        return ready

    def check_new_archives(self):
        """Judge archives made in this change; committed history is never re-judged unless --audit is enabled.

        A task moves to done/ with its checkboxes ticked, a `Check after` or
        `Check waived`, a `Review:` line, and no placeholder Base commit
        (CONVENTIONS §2). In tracked mode only paths absent from HEAD's tree
        are checked by default, so an old archive that predates the rule (or a
        checkout of one) stays quiet. In local docs mode nothing under done/ is
        committed, so the ledger (.workflow/done/.ledger) stands in for HEAD:
        `task archive` records every archive it makes, the switch to local mode
        seeds the ledger with the archives present at that moment, and every
        done/ task missing from the ledger is judged. Passing --audit checks
        all archived tasks in both modes. Rule 9 — a Status still present
        under done/ — is validate-only, since `task archive` strips it.
        """
        committed = set()
        if not self.audit:
            if self.docs_mode == "local":
                # The entry exempts the archive only while the file is exactly
                # what `task archive` (or the mode switch) recorded; an edited
                # or replaced file is judged like a new archive.
                for rel_path, digest in read_ledger(self.wf).items():
                    full = os.path.join(self.root, rel_path)
                    if digest and ledger_file_hash(full) == digest:
                        committed.add(rel_path)
            else:
                if not self.head_exists():
                    return
                ready, listing = git_result(self.root, "ls-tree", "-r", "--name-only", "HEAD", "--",
                                            ".workflow/done")
                if not ready:
                    return
                committed = set(listing.splitlines())
        for path in self.files:
            rel = self.rel(path)
            if not rel.startswith(".workflow/done/"):
                continue
            if not self.audit and rel in committed:
                continue
            shown = visible_lines(self.lines(path))
            meta = self.meta[path]
            spike = meta.get("task type").strip().lower() == "spike"
            for line, message, suggestion in archive_proof_problems(shown, meta, spike=spike):
                self.issue("ERROR", path, line, message, suggestion)
            if "status" in meta.field:
                self.issue("ERROR", path, meta.line.get("status", 1),
                           "archived task still has a Status",
                           "Drop the Status field; only `workflow task archive` may move a task.")

    def specs(self):
        """(effort, path, meta) for every spec file, sorted by effort."""
        found = []
        if self.staged and self.docs_mode != "local":
            ready, listing = git_result(self.root, "ls-files", "--stage", "--", ".workflow/specs")
            if ready and listing:
                for line in listing.splitlines():
                    parts = line.split(None, 2)
                    if len(parts) < 3:
                        continue
                    rest = parts[2].split("\t", 1)
                    if len(rest) != 2:
                        continue
                    stage_num, rel = rest[0].strip(), rest[1].strip()
                    if stage_num != "0" or not rel.endswith(".md"):
                        continue
                    path = os.path.join(self.root, rel)
                    name = os.path.basename(rel)[:-3]
                    found.append((name, path, read_fields(path, lines=self.lines(path))))
            return sorted(found, key=lambda x: x[0])

        specs_dir = os.path.join(self.wf, "specs")
        if not os.path.isdir(specs_dir):
            return found
        for name in sorted(os.listdir(specs_dir)):
            path = os.path.join(specs_dir, name)
            if name.endswith(".md") and os.path.isfile(path):
                if os.path.islink(path) and not is_safe_path(path, self.root):
                    continue
                found.append((name[:-3], path, read_fields(path, lines=self.lines(path))))
        return found

    def check_spec_done_with_open_tasks(self):
        """A done spec whose effort still has a task under tasks/ was closed too early."""
        for effort, path, meta in self.specs():
            if meta.get("status").strip().lower() != "done":
                continue
            open_paths = sorted(p for p in self.files
                                if p.startswith(self.tasks_dir) and self.effort.get(p) == effort)
            if not open_paths:
                continue
            number = self.number[open_paths[0]]
            self.issue("ERROR", path, meta.line.get("status", 1),
                       "specs/%s.md says done but %s is still open"
                       % (effort, task_ref(effort, number)),
                       "Set the spec back to in progress (CONVENTIONS §4), or archive the task.")

    def check_spec_acceptance(self):
        """A spec that turns done in this change needs the user's acceptance on record.

        flow-close writes one `**Accepted:**` line per acceptance, and a reopening
        needs a fresh one, so the count must cover 1 + the number of ## Reopened
        headings. A spec already done in HEAD is history and stays quiet by default.
        Passing --audit checks all done specs.
        """
        for effort, path, meta in self.specs():
            if meta.get("status").strip().lower() != "done":
                continue
            if not self.audit and self.docs_mode != "local":
                if not self.head_exists():
                    return
                ready, text = git_result(self.root, "show", "HEAD:.workflow/specs/%s.md" % effort)
                if ready and read_fields(path, split_text(text)).get("status").strip().lower() == "done":
                    continue
            required, accepted = 1, 0
            closeout = os.path.join(self.done_dir, effort, "closeout.md")
            lines = self.file_lines(closeout)
            if lines is not None:
                required += sum(1 for line in lines if REOPENED_RE.match(line))
                accepted = sum(1 for line in lines if ACCEPTED_RE.match(line))
            if accepted < required:
                self.issue("ERROR", path, meta.line.get("status", 1),
                           "specs/%s.md is marked done without a recorded acceptance" % effort,
                           "flow-close records `**Accepted:** <date> by <name>` in "
                           "done/%s/closeout.md once the user accepts." % effort)

    def check_decisions(self):
        path = os.path.join(self.wf, "decisions.md")
        lines = self.file_lines(path)
        if lines is None:
            self.issue("WARNING", path, 1, "decision log is missing",
                       "Create .workflow/decisions.md with ## Entries.")
            return
        for line, message, suggestion in decision_problems(lines):
            self.issue("ERROR", path, line, message, suggestion)

    def check_standards(self):
        path = os.path.join(self.wf, "standards.md")
        lines = self.file_lines(path)
        if lines is None:
            return
        for lineno, line in enumerate(lines, 1):
            if STANDARDS_PLACEHOLDER_RE.search(line):
                self.issue("WARNING", path, lineno,
                           "standards.md contains unfilled placeholder",
                           "Fill in or remove placeholders in .workflow/standards.md.")
                break
        if len(lines) > 80:
            self.issue("WARNING", path, 1,
                       "standards.md is %d lines; keep it under one screen (80 lines)" % len(lines),
                       "Move long-form material to docs/ or .workflow/research/ and leave a "
                       "one-line pointer.")

    def check_temp_in_check(self):
        """Warn when an open task's Check command redirects output to /tmp or /var/tmp."""
        for path in self.files:
            if not path.startswith(self.tasks_dir):
                continue
            check_val = self.meta[path].get("check", "")
            if check_val and CHECK_TEMP_OUT_RE.search(check_val):
                self.issue("WARNING", path, self.line_of(path, "check"),
                           "Check writes output to a temporary path",
                           "Write check logs and receipts under the Evidence directory named in standards.md instead of /tmp.")

    def check_progress_size(self):
        """An open task file's ## Progress is state, not a log (CONVENTIONS §7).
        Archives answer this too under --audit."""
        for path in self.files:
            if not path.startswith(self.tasks_dir):
                if not (self.audit and path.startswith(self.done_dir)):
                    continue
            lines = self.lines(path)
            if not lines:
                continue
            fence = None
            in_comment = False
            in_progress = False
            progress_heading_line = 1
            fence_start_line = 1
            fence_inner_lines = []
            warned_fences = []
            outside_nonempty = 0
            outside_chars = 0
            for lineno, line in enumerate(lines, 1):
                if fence is not None:
                    new_fence, is_delim = next_fence_state(fence, line)
                    if in_progress:
                        if is_delim:
                            inner_count = len(fence_inner_lines)
                            if inner_count > 25:
                                warned_fences.append((fence_start_line, inner_count))
                            else:
                                outside_nonempty += sum(1 for l in fence_inner_lines if l.strip())
                                outside_chars += sum(len(l) for l in fence_inner_lines)
                            if line.strip():
                                outside_nonempty += 1
                            outside_chars += len(line)
                            fence = None
                        else:
                            fence_inner_lines.append(line)
                    else:
                        fence = new_fence
                    continue
                was_comment = in_comment
                cleaned, in_comment = strip_comments(line, in_comment)
                if (was_comment or in_comment) and not cleaned.strip():
                    continue
                new_fence, is_delim = next_fence_state(None, cleaned)
                if is_delim:
                    fence = new_fence
                    if in_progress:
                        fence_start_line = lineno
                        fence_inner_lines = []
                        if cleaned.strip():
                            outside_nonempty += 1
                        outside_chars += len(cleaned)
                    continue
                m = H2_RE.match(cleaned.strip())
                if m:
                    heading = m.group(1).strip().rstrip(":").strip().lower()
                    if heading == "progress":
                        if not in_progress:
                            progress_heading_line = lineno
                        in_progress = True
                    elif in_progress:
                        in_progress = False
                    continue
                if in_progress:
                    if cleaned.strip():
                        outside_nonempty += 1
                    outside_chars += len(cleaned)
            if in_progress and fence is not None:
                inner_count = len(fence_inner_lines)
                if inner_count > 25:
                    warned_fences.append((fence_start_line, inner_count))
                else:
                    outside_nonempty += sum(1 for l in fence_inner_lines if l.strip())
                    outside_chars += sum(len(l) for l in fence_inner_lines)
            for fline, icount in warned_fences:
                self.issue("WARNING", path, fline,
                           "## Progress contains a %d-line code block; move logs to the Evidence directory" % icount,
                           "Save command output and logs in the Evidence directory and keep a one-line summary in ## Progress.")
            if outside_nonempty > 60 or outside_chars > 8000:
                self.issue("WARNING", path, progress_heading_line,
                           "## Progress is %d non-empty lines (%d chars); ## Progress holds current state, not a log"
                           % (outside_nonempty, outside_chars),
                           "Summarise superseded attempts in one line each, replace stale handoff notes, and move detailed receipts to the Evidence directory.")

ISO_TIME_RE = re.compile(r"^[0-9-]+T[0-9][0-9]:[0-9][0-9](:[0-9][0-9](\.[0-9]+)?)?"
                         r"(Z|[+-][0-9][0-9]:[0-9][0-9])?$")
DATE_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
DECISION_HEADING_RE = re.compile(r"^[^ \t]+[ \t]+-[ \t]+[^ \t]")
DECISION_OUTSIDE_RE = re.compile(r"^[ \t]*-[ \t]+\*\*(Decided|Instead of|Because|Decided by|Revisit when|Supersedes|Effort):")
DECIDED_BY_RE = re.compile(r"^(user|agent)([ \t.(]|$)")


def valid_iso(value):
    base = value.split("T", 1)[0]
    if not DATE_RE.match(base):
        return False
    year, month, day = int(base[:4]), int(base[5:7]), int(base[8:10])
    if month < 1 or month > 12:
        return False
    if month == 2:
        days = 29 if (year % 4 == 0 and (year % 100 != 0 or year % 400 == 0)) else 28
    elif month in (4, 6, 9, 11):
        days = 30
    else:
        days = 31
    if day < 1 or day > days:
        return False
    if value == base:
        return True
    if not ISO_TIME_RE.match(value):
        return False
    rest = value[11:]
    hour, minute = int(rest[0:2]), int(rest[3:5])
    second = int(rest[6:8]) if rest[5:6] == ":" else 0
    if hour > 23 or minute > 59 or second > 59:
        return False
    m = re.search(r"[+-]", rest)
    if m:
        offset = rest[m.start() + 1:]
        if int(offset[0:2]) > 23 or int(offset[3:5]) > 59:
            return False
    return True


def decision_problems(lines):
    """[(line, message, suggestion)] for decisions.md content."""
    problems = []
    state = {"entry": False, "start": 0, "values": {}}

    def finish():
        if not state["entry"]:
            return
        for name in DECISION_REQUIRED_FIELDS:
            if not state["values"].get(name):
                problems.append((state["start"], "missing or empty decision field %s" % name,
                                 "Add - **%s:** meaningful content." % name))
        for opt_field in ("Revisit when", "Supersedes", "Effort"):
            if opt_field in seen and not state["values"].get(opt_field):
                problems.append((state["start"], "missing or empty decision field %s" % opt_field,
                                 "Add - **%s:** meaningful content, or omit the field." % opt_field))
    fence = None
    in_comment = entries = False
    seen = {}
    pending = ""
    for number, s in enumerate(lines, 1):
        if fence is not None:
            fence, _ = next_fence_state(fence, s)
            continue
        was_comment = in_comment
        s, in_comment = strip_comments(s, in_comment)
        if (was_comment or in_comment) and not s.strip():
            continue
        fence, is_delim = next_fence_state(None, s)
        if is_delim:
            continue
        if re.match(r"^##[ \t]+Entries[ \t]*$", s):
            finish()
            entries, state["entry"] = True, False
            continue
        if not entries:
            continue
        if re.match(r"^##[ \t]+[^#]", s):
            finish()
            state.update(entry=True, start=number, values={})
            seen, pending = {}, ""
            title = re.sub(r"^##[ \t]+", "", s)
            date = re.split(r"[ \t]", title, maxsplit=1)[0]
            if not valid_iso(date) or not DECISION_HEADING_RE.match(title):
                problems.append((number, "malformed decision heading",
                                 "Use ## ISO-date - title with a valid ISO8601 date or timestamp."))
            continue
        if not state["entry"]:
            if DECISION_OUTSIDE_RE.match(s):
                problems.append((number, "decision field outside an entry",
                                 "Add ## ISO-date - title above it."))
            continue
        v = re.sub(r"^[ \t]*-[ \t]+", "", s.replace("**", ""), count=1)
        key = v.split(":", 1)[0]
        if key in DECISION_FIELDS:
            seen[key] = seen.get(key, 0) + 1
            if seen[key] > 1:
                problems.append((number, "duplicate decision field %s" % key,
                                 "Keep one %s field per entry." % key))
            v = v.split(":", 1)[1].strip(" \t\r") if ":" in v else ""
            state["values"][key] = bool(v)
            pending = key
            if key == "Decided by" and not DECIDED_BY_RE.match(v):
                problems.append((number, "invalid Decided by field",
                                 "Use user or agent."))
        elif pending and re.match(r"^[ \t]+[^ \t]", s):
            state["values"][pending] = True
        elif s.strip(" \t\r"):
            pending = ""
    finish()
    if not entries:
        problems.append((1, "missing ## Entries section", "Add ## Entries before the decision log."))
    return problems


def version_tuple(text):
    """(major, minor, patch) of a dotted version string, missing parts as 0."""
    parts = []
    for piece in (text or "").split(".")[:3]:
        digits = ""
        for ch in piece:
            if ch.isdigit():
                digits += ch
            else:
                break
        parts.append(int(digits) if digits else 0)
    while len(parts) < 3:
        parts.append(0)
    return tuple(parts)


def version_drift_line(root):
    """One-line drift warning when the project's workflow is a minor or more
    behind this CLI, else ''. stderr nudges already cover the reverse."""
    vf = os.path.join(root, ".workflow", ".workflow-version")
    if not os.path.isfile(vf):
        return ""
    project = ""
    try:
        for line in read_lines(vf):
            if line.startswith("version: "):
                project = line[len("version: "):].strip()
                break
    except OSError:
        return ""
    if not project or project == VERSION:
        return ""
    mine = version_tuple(project)
    ours = version_tuple(VERSION)
    if ours[:2] > mine[:2]:
        return ("project workflow is %s, this CLI is %s: run 'workflow update'"
                % (project, VERSION))
    return ""


def cmd_validate(args):
    opts, code = parse_common(args, VALIDATE_USAGE, ("strict", "audit", "staged"))
    if code is not None:
        return code
    root = project_root()
    if opts["staged"]:
        ready, _ = git_result(root, "rev-parse", "--is-inside-work-tree")
        if not ready:
            sys.stderr.write("Error: --staged requires a git repository\n")
            return 2
    share_local_docs(root)
    validator = Validator(root, audit=opts["audit"], staged=opts["staged"])
    validator.run()
    issues = collapse_issues(validator.issues)
    errors = sum(1 for i in issues if i["severity"] == "ERROR")
    warnings = sum(1 for i in issues if i["severity"] != "ERROR")
    if errors or (opts["strict"] and warnings):
        status = 2
    elif warnings:
        status = 1
    else:
        status = 0
    drift = version_drift_line(root)
    if opts["format"] == "json":
        out = {"valid": status == 0 and errors == 0 and warnings == 0, "errors": errors,
               "warnings": warnings, "tasks": len(validator.files), "issues": issues}
        if drift:
            out["version_drift"] = drift
        sys.stdout.write(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n")
        return status
    color = colors_enabled(opts["no_color"])
    red, yellow, blue, off = ("\033[31m", "\033[33m", "\033[34m", "\033[0m") if color else ("",) * 4
    out = []
    for item in issues:
        warn = item["severity"] == "WARNING"
        count = ""
        if item.get("count", 1) > 1:
            count = " (x%d)" % item["count"]
        out.append("%s%s:%s %s:%d: %s%s\n  Fix: %s\n" % (
            yellow if warn else red, "Warning" if warn else "Error", off,
            item["file"], item["line"], item["message"], count, item["suggestion"]))
    if status == 0:
        out.append("%sWorkflow is valid (%d task files).%s\n" % (blue, len(validator.files), off))
    else:
        out.append("%d error(s), %d warning(s).\n" % (errors, warnings))
    if drift:
        out.append("%sWarning:%s %s\n" % (yellow, off, drift))
    sys.stdout.write("".join(out))
    return status



# ------------------------------------------------------------------- next

NEXT_USAGE = """workflow next - suggest what to work on next

Usage: workflow next [--effort SLUG] [--all] [--brief] [--format text|json] [--no-color]

Shows the top five ready tasks (or all with --all): not started, and every blocker archived under
.workflow/done/ ("Blocked by: None" also accepts "None, can start now"), with
their effort goal and Check preview. Efforts rank by the **Priority:** of
.workflow/specs/<effort>.md: critical, high, normal (default), low; ties sort
by task number.

On a branch, the first line names the tree and how far behind main it is. A
task archived on main but still present here is listed as landed: merge main.
An effort whose spec declares **Integration branch:** B lands on B instead:
on B or its task branches, B's archives count as landed; on any other branch
the effort is reported under "Integrating on another branch" and its tasks
are neither ready nor counted.

Started tasks are listed above the ready ones, never as ready: paused, needing
replanning (Status: blocked), in progress, landed, or finished on a branch but
not landed. A task counts as started when its file in this tree has a Status,
or when a task branch <effort>/<NN>-<slug> exists locally or on a remote
(under pr, git fetch first); the branch's copy of the task file gives its
Status. Branches that all claim one task are named last.

Also reported: research notes with open questions under .workflow/research/;
tasks whose checklist is complete but not archived; efforts ready to close;
specs with no tasks; ready tasks sharing a **Resources:** name; and stale
worktrees whose branch already merged. These print even when no task files
exist. With --effort, research notes and worktrees are omitted and the effort
scoped sections are filtered to that effort.

Options:
  --effort SLUG  Scope output to a single effort slug
  --all          Return all ready tasks (and every stale worktree) instead of capping at five
  --brief        Compact snapshot; print nothing when the queue is idle
  --format TYPE  Output text (default) or JSON
  --no-color     Disable terminal colors
  -h, --help     Show this help
"""


def spec_info(wf, effort, cache):
    """(priority, rank, goal) for an effort from specs/<effort>.md."""
    if effort in cache:
        return cache[effort]
    priority, goal = "normal", "(not specified)"
    path = os.path.join(wf, "specs", effort + ".md")
    if effort != "none" and os.path.isfile(path):
        lines = read_lines(path)
        priority = read_fields(path, lines).get("priority", "normal").lower() or "normal"
        goal = spec_goal(lines) or goal
    if priority not in PRIORITY_RANK:
        sys.stderr.write("Warning: unknown priority '%s' for effort %s; using normal\n" % (priority, effort))
        priority = "normal"
    cache[effort] = (priority, PRIORITY_RANK[priority], goal)
    return cache[effort]


def spec_goal(lines):
    """First non-empty line under `## What this is for`."""
    inside = False
    for _, line in visible_lines(lines):
        text = line.strip()
        if text.startswith("#"):
            if inside:
                return ""
            m = H2_RE.match(text)
            if m and m.group(1).strip().rstrip(":").strip().lower() == "what this is for":
                inside = True
            continue
        if inside and text:
            return text
    return ""


def spec_check_ids(wf, effort):
    """Check IDs ({'W1', ...}) the effort's spec defines, or an empty set.

    IDs are the bolded labels of the bullets under `## How we will know it
    works`: `- **W1.** <what command, what result>`. A spec without that section,
    or one that lists no IDs, yields an empty set and disables the check.
    """
    path = os.path.join(wf, "specs", effort + ".md")
    if effort == "none" or not os.path.isfile(path):
        return set()
    found = set()
    inside = False
    for _, line in visible_lines(read_lines(path)):
        text = line.strip()
        if text.startswith("#"):
            m = H2_RE.match(text)
            if m:
                title = m.group(1).strip().rstrip(":").strip().lower()
                inside = title == "how we will know it works"
            continue
        if inside:
            m = SPEC_CHECK_RE.match(text)
            if m:
                found.add(m.group(1))
    return found


# A started task's file lives on its branch until it lands (CONVENTIONS §7), so
# `next` reads task branches to tell claimed, paused and blocked tasks from ready ones.
TASK_BRANCH_RE = re.compile(r"^([a-z0-9]+(?:-[a-z0-9]+)*)/([0-9]+)-([^/]+)$")
STARTED_ORDER = {"paused": 0, "blocked": 1, "active": 2, "landed": 3, "finished": 4}


def git_out(root, *args):
    """stdout of a git command run in root, or None when it fails."""
    try:
        proc = subprocess.run(["git", "-C", root] + list(args), stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, universal_newlines=True)
    except OSError:
        return None
    return proc.stdout if proc.returncode == 0 else None


def git_cat_batch(root, specs, check_only=False):
    """Run `git cat-file --batch` (or `--batch-check`) once across `specs`.

    Returns `{spec: (oid, obj_type, body_bytes_or_None)}` for existing objects.
    """
    if not specs:
        return {}
    unique = list(dict.fromkeys(specs))
    flag = "--batch-check" if check_only else "--batch"
    payload = ("\n".join(unique) + "\n").encode("utf-8")
    try:
        proc = subprocess.run(["git", "-C", root, "cat-file", flag],
                              input=payload, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL)
    except OSError:
        return {}
    if proc.returncode != 0:
        return {}
    raw = proc.stdout
    pos = 0
    out = {}
    for spec in unique:
        nl = raw.find(b"\n", pos)
        if nl < 0:
            break
        header = raw[pos:nl].decode("utf-8", "replace")
        pos = nl + 1
        parts = header.split()
        if header.endswith(" missing") and (len(parts) < 3 or not parts[2].isdigit()):
            continue
        if len(parts) < 3 or not parts[2].isdigit():
            continue
        oid, obj_type, size = parts[0], parts[1], int(parts[2])
        if check_only:
            out[spec] = (oid, obj_type, None)
        else:
            body = raw[pos:pos + size]
            pos += size + 1
            out[spec] = (oid, obj_type, body)
    return out


def strip_remote_prefix(rest, remotes):
    """Strip the remote prefix from refs/remotes/<rest>, supporting multi-slash remotes."""
    for remote in remotes:
        prefix = remote + "/"
        if rest.startswith(prefix):
            return rest[len(prefix):]
    parts = rest.split("/")
    if len(parts) >= 3:
        return "/".join(parts[-2:])
    return parts[1] if len(parts) == 2 else ""


def list_branch_refs(root):
    """[(refname, branch_name, commit_oid, is_local)] with local branches first, newest first."""
    listing = git_out(root, "for-each-ref", "--sort=-committerdate",
                      "--format=%(refname)\t%(objectname)", "refs/heads", "refs/remotes")
    if not listing:
        return []
    remotes = None
    heads, remote_refs = [], []
    for row in listing.splitlines():
        if "\t" not in row:
            continue
        refname, oid = row.split("\t", 1)
        oid = oid.strip()
        if refname.startswith("refs/heads/"):
            heads.append((refname, refname[len("refs/heads/"):], oid, True))
        elif refname.startswith("refs/remotes/"):
            if remotes is None:
                raw_remotes = (git_out(root, "remote") or "").splitlines()
                remotes = sorted((r.strip() for r in raw_remotes if r.strip()), key=len, reverse=True)
            name = strip_remote_prefix(refname[len("refs/remotes/"):], remotes)
            if name and name != "HEAD" and not name.endswith("/HEAD"):
                remote_refs.append((refname, name, oid, False))
    return heads + remote_refs


def parse_done_tree(root, tree_oid, tree_cache):
    """Set of archived task refs inside a `.workflow/done` git tree OID."""
    if tree_oid in tree_cache:
        return tree_cache[tree_oid]
    found = set()
    listing = git_out(root, "ls-tree", "-r", tree_oid)
    if listing:
        flat_blobs = {}
        for line in listing.splitlines():
            parts = line.split(None, 2)
            if len(parts) < 3 or parts[1] != "blob":
                continue
            rest = parts[2].split("\t", 1)
            if len(rest) != 2:
                continue
            oid, rel = rest[0].strip(), rest[1].strip()
            path_parts = rel.split("/")
            if len(path_parts) >= 2:
                m = TASK_FILE_RE.match(path_parts[-1])
                if m:
                    found.add(task_ref(path_parts[0], norm_number(m.group(1))))
            elif len(path_parts) == 1:
                m = TASK_FILE_RE.match(path_parts[0])
                if m:
                    flat_blobs[oid] = norm_number(m.group(1))
        if flat_blobs:
            blobs = git_cat_batch(root, list(flat_blobs.keys()), check_only=False)
            for oid, number in flat_blobs.items():
                entry = blobs.get(oid)
                if entry and entry[2]:
                    meta = read_fields("", lines=split_text(entry[2].decode("utf-8", "replace")))
                    effort = meta.get("effort")
                    if effort and SLUG_RE.match(effort):
                        found.add(task_ref(effort, number))
    tree_cache[tree_oid] = found
    return found


def batch_done_by_commit(root, oids, done_cache, tree_cache):
    """Populate `done_cache[oid]` -> archived task refs for a batch of commit OIDs."""
    missing = [oid for oid in dict.fromkeys(oids) if oid and oid not in done_cache]
    if not missing:
        return
    specs = ["%s:.workflow/done" % oid for oid in missing]
    checked = git_cat_batch(root, specs, check_only=True)
    for oid in missing:
        entry = checked.get("%s:.workflow/done" % oid)
        if entry and entry[1] == "tree":
            done_cache[oid] = parse_done_tree(root, entry[0], tree_cache)
        else:
            done_cache[oid] = set()


def batch_branch_task_statuses(root, candidates, done_cache):
    """Return `{(task_ref, branch_name): status}` for `(task_ref, branch_name, oid)` items."""
    if not candidates:
        return {}
    specs = []
    item_paths = []
    for t_ref, b_name, oid in candidates:
        effort, rest = b_name.split("/", 1)
        p1 = "%s:.workflow/tasks/%s/%s.md" % (oid, effort, rest)
        p2 = "%s:.workflow/tasks/%s.md" % (oid, rest)
        p_done = "%s:.workflow/done/%s/%s.md" % (oid, effort, rest)
        specs.extend((p1, p2, p_done))
        item_paths.append((t_ref, b_name, oid, p1, p2, p_done))
    blobs = git_cat_batch(root, specs, check_only=False)
    out = {}
    for t_ref, b_name, oid, p1, p2, p_done in item_paths:
        found_task = blobs.get(p1) or blobs.get(p2)
        if found_task and found_task[1] == "blob":
            text = found_task[2].decode("utf-8", "replace")
            lines = [line[:-1] if line.endswith("\r") else line for line in text.split("\n")]
            status = read_fields(p1, lines).get("status").lower()
            out[(t_ref, b_name)] = status if status in ("paused", "blocked") else "active"
        elif p_done in blobs or t_ref in done_cache.get(oid, ()):
            out[(t_ref, b_name)] = "finished"
        else:
            out[(t_ref, b_name)] = "active"
    return out


def is_ancestor_commit(root, ancestor_oid, descendant_oid, cache):
    """True when `ancestor_oid` is already merged into (or equal to) `descendant_oid`."""
    if not ancestor_oid or not descendant_oid:
        return False
    if ancestor_oid == descendant_oid:
        return True
    key = (ancestor_oid, descendant_oid)
    if key not in cache:
        ok, _ = git_result(root, "merge-base", "--is-ancestor", ancestor_oid, descendant_oid)
        cache[key] = ok
    return cache[key]


def current_branch(root):
    """The checked-out branch, or None on a detached HEAD."""
    name = (git_out(root, "symbolic-ref", "-q", "--short", "HEAD") or "").strip()
    return name or None

def main_branch(root):
    """`main` if it exists, else `master`, else None."""
    for name in ("main", "master"):
        if git_out(root, "rev-parse", "--verify", "--quiet", "--end-of-options",
                   "refs/heads/" + name) is not None:
            return name
    return None


def resolve_branch(root, name):
    """The refname that resolves `name` locally or as origin/`name`, or None."""
    for candidate in (name, "origin/" + name):
        if git_out(root, "rev-parse", "--verify", "--quiet", "--end-of-options",
                   candidate + "^{commit}") is not None:
            return candidate
    return None


def tree_info(root):
    """Where this working tree sits relative to the main branch."""
    branch = current_branch(root)
    head = (git_out(root, "rev-parse", "--short", "HEAD") or "").strip() or None
    main = main_branch(root)
    behind = 0
    if main and branch != main and head:
        count = (git_out(root, "rev-list", "--count", "HEAD.." + main) or "").strip()
        if count.isdigit():
            behind = int(count)
    return {"branch": branch, "head": head, "main": main, "behind_main": behind}


def tree_header(tree):
    """The first `next` line: which tree is being read and how stale it is."""
    main = tree["main"]
    if not main or tree["branch"] == main or not tree["head"]:
        return ""
    label = tree["branch"] or "detached HEAD"
    if tree["behind_main"]:
        return "Reading %s (%s); %s is %d commit(s) ahead.\n" % (
            label, tree["head"], main, tree["behind_main"])
    return "Reading %s (%s).\n" % (label, tree["head"])


def branch_effort_counts(root, ref, effort):
    """(archived, open) task-file counts for one effort in a branch's tree."""
    counts = []
    for area in ("done", "tasks"):
        total = 0
        tree = git_out(root, "ls-tree", "-r", "--name-only", ref, "--",
                       ".workflow/%s/%s" % (area, effort))
        for rel in (tree or "").splitlines():
            parts = rel.split("/")
            if (len(parts) >= 4 and parts[0] == ".workflow" and parts[1] == area
                    and parts[2] == effort and TASK_FILE_RE.match(parts[-1])):
                total += 1
        counts.append(total)
    return counts[0], counts[1]


PATH_CONNECTORS = {"and", "or", "plus", "&", "+"}
FILE_EXT_RE = re.compile(r"^[A-Za-z0-9_.-]+\.[A-Za-z][A-Za-z0-9_+-]*$")
DOTFILE_RE = re.compile(r"^\.[A-Za-z][A-Za-z0-9._-]*$")
FILES_NONE_RE = re.compile(r"^(none|n/a|na)$", re.IGNORECASE)


def _clean_path_token(root, token):
    token = token.strip().strip("`'\"").strip()
    if token.endswith((".", ":", ";")) and not token.endswith(".."):
        token = token.rstrip(".:;").strip("`'\"").strip()
    if (not token or FILES_NONE_RE.match(token)
            or (token.startswith("<") and token.endswith(">"))):
        return ""
    if " " in token or "\t" in token or "|" in token:
        return ""
    while token.startswith("./"):
        token = token[2:]
    if "*" in token:
        prefix = token.split("*", 1)[0].rstrip("/")
        token = prefix if prefix else token
    token = token.rstrip("/")
    if not token or token in (".", "..") or token.lower() in PATH_CONNECTORS:
        return ""
    if "/" in token or DOTFILE_RE.match(token) or FILE_EXT_RE.match(token):
        return token
    if os.path.exists(os.path.join(root, token)):
        return token
    return ""


def parse_task_files_field(root, raw):
    """Normalized path list extracted from a task's `Files:` field."""
    if not raw or not raw.strip():
        return []
    cleaned = re.sub(r"\([^)`]*\)", " ", raw)
    out = []

    def add(candidate):
        norm = _clean_path_token(root, candidate)
        if norm and norm not in out:
            out.append(norm)

    def resolve_segment(segment):
        parts = [p for p in re.findall(r"`[^`]+`|\S+", segment)
                 if p.strip("`'\"").lower() not in PATH_CONNECTORS]
        resolved = [_clean_path_token(root, p) for p in parts]
        if parts and all(resolved):
            for norm in resolved:
                if norm not in out:
                    out.append(norm)
        else:
            for quoted in re.findall(r"`([^`]+)`", segment):
                add(quoted)

    if "," in cleaned or ";" in cleaned:
        for chunk in re.split(r"[,;]+", cleaned):
            if chunk.strip():
                resolve_segment(chunk)
        return out
    resolve_segment(cleaned)
    return out


def compute_file_overlaps(ready_tasks):
    """Shared paths across ready tasks (exact match or parent/child directory)."""
    overlaps = {}
    for i in range(len(ready_tasks)):
        t1 = ready_tasks[i]
        for j in range(i + 1, len(ready_tasks)):
            t2 = ready_tasks[j]
            for p1 in t1["files"]:
                for p2 in t2["files"]:
                    shared = None
                    if p1 == p2 or p2.startswith(p1 + "/"):
                        shared = p1
                    elif p1.startswith(p2 + "/"):
                        shared = p2
                    if shared:
                        overlaps.setdefault(shared, set()).update((t1["task"], t2["task"]))
    return [{"path": path, "tasks": sorted(refs)}
            for path, refs in sorted(overlaps.items(), key=lambda kv: (-len(kv[1]), kv[0]))]


def compute_resource_overlaps(ready_tasks):
    """Resources shared by ready tasks — a device, port, or license used one at a time."""
    overlaps = {}
    for task in ready_tasks:
        for name in task.get("resources", ()):
            overlaps.setdefault(name, []).append(task["task"])
    return [{"resource": name, "tasks": sorted(refs)}
            for name, refs in sorted(overlaps.items()) if len(refs) >= 2]


def parse_resources(raw):
    """Normalized resource names from a task's `Resources:` field."""
    if not raw:
        return []
    names = []
    for token in raw.split(","):
        name = token.strip().strip("`").strip().lower()
        if not name or FILES_NONE_RE.match(name):
            continue
        if name not in names:
            names.append(name)
    return names


def spec_files(wf, target_effort=None):
    """[(effort, path, meta)] for the spec files present in this tree."""
    specs_dir = os.path.join(wf, "specs")
    found = []
    if not os.path.isdir(specs_dir):
        return found
    for name in sorted(os.listdir(specs_dir)):
        path = os.path.join(specs_dir, name)
        if not name.endswith(".md") or not os.path.isfile(path):
            continue
        effort = name[:-3]
        if target_effort and effort != target_effort:
            continue
        found.append((effort, path, read_fields(path)))
    return found


def closeout_sections(spec_statuses, open_counts, done_counts, integrating_efforts):
    """(ready_to_close, specs_without_tasks) for specs and the task counts around them."""
    ready_to_close = []
    specs_without_tasks = []
    for effort, status in sorted(spec_statuses):
        if effort in integrating_efforts:
            continue
        opened = open_counts.get(effort, 0)
        archived = done_counts.get(effort, 0)
        if status != "done" and opened == 0 and archived >= 1:
            ready_to_close.append(effort)
        if status in ("proposed", "in progress") and opened == 0 and archived == 0:
            specs_without_tasks.append(effort)
    return ready_to_close, specs_without_tasks


def worktree_entries(root):
    """Parsed blocks of `git worktree list --porcelain`, main worktree first."""
    listing = git_out(root, "worktree", "list", "--porcelain")
    if not listing:
        return []
    entries = []
    current = None
    for line in listing.splitlines():
        if not line.strip():
            if current is not None:
                entries.append(current)
                current = None
            continue
        key, _, value = line.partition(" ")
        if key == "worktree":
            if current is not None:
                entries.append(current)
            current = {"path": value.strip(), "head": "", "branch": None}
            continue
        if current is None:
            continue
        if key == "HEAD":
            current["head"] = value.strip()
        elif key == "branch":
            current["branch"] = value.strip()
    if current is not None:
        entries.append(current)
    return entries


def stale_worktrees(root, wf):
    """[{"path","branch","merged_into"}] for worktrees whose branch already merged.

    A worktree is stale when its branch tip is a strict ancestor of the main
    branch or of an `Integration branch` a spec declares, and is not that target
    branch itself. One `git branch --merged` per target keeps it batched.
    """
    main = main_branch(root)
    if not main:
        return []
    targets = []
    main_oid = (git_out(root, "rev-parse", "--verify", "--quiet",
                        "refs/heads/" + main + "^{commit}") or "").strip()
    if not main_oid:
        return []
    targets.append((main, main_oid))
    for _, _, meta in spec_files(wf):
        declaration = meta.get("integration branch").strip()
        if not declaration or (declaration.startswith("<") and declaration.endswith(">")):
            continue
        if declaration in [label for label, _ in targets]:
            continue
        resolved = resolve_branch(root, declaration)
        if not resolved:
            continue
        oid = (git_out(root, "rev-parse", "--verify", "--quiet",
                       "--end-of-options", resolved + "^{commit}") or "").strip()
        if oid:
            targets.append((declaration, oid))
    merged_by_target = {}
    for label, oid in targets:
        listing = git_out(root, "branch", "--merged", oid, "--format=%(refname:short)")
        merged_by_target[label] = set((listing or "").splitlines())
    target_branches = set(label for label, _ in targets)
    found = []
    for entry in worktree_entries(root)[1:]:
        ref = entry["branch"] or ""
        if not ref.startswith("refs/heads/"):
            continue
        branch = ref[len("refs/heads/"):]
        if branch in target_branches:
            continue
        merged_into = None
        for label, oid in targets:
            if branch in merged_by_target[label] and entry["head"] and entry["head"] != oid:
                merged_into = label
                break
        if merged_into is None:
            continue
        found.append({"path": entry["path"], "branch": branch, "merged_into": merged_into})
    found.sort(key=lambda item: item["path"].encode("utf-8", "surrogateescape"))
    return found


def open_research(root, wf):
    """[{"path","slug","title","open"}] for research notes with open questions.

    Only top-level `.workflow/research/*.md` files are scanned; `open` counts the
    unticked `- [ ]` items under a `## Open questions` heading.
    """
    research_dir = os.path.join(wf, "research")
    if not os.path.isdir(research_dir):
        return []
    found = []
    for name in sorted(os.listdir(research_dir)):
        if not name.endswith(".md"):
            continue
        path = os.path.join(research_dir, name)
        if not os.path.isfile(path):
            continue
        lines = read_lines(path)
        open_count = 0
        inside = False
        title = ""
        for _, line in visible_lines(lines):
            text = line.strip()
            m = H2_RE.match(text)
            if m:
                inside = m.group(1).strip().rstrip(":").strip().lower() == "open questions"
                continue
            if inside:
                if UNTICKED_RE.match(text):
                    open_count += 1
                continue
            if not title and text.startswith("# ") and not text.startswith("## "):
                heading = text[2:].strip()
                lower = heading.lower()
                for prefix in ("research:", "map:"):
                    if lower.startswith(prefix):
                        heading = heading[len(prefix):].strip()
                        break
                title = heading
        if not open_count:
            continue
        slug = name[:-3]
        found.append({"path": os.path.relpath(path, root).replace(os.sep, "/"), "slug": slug,
                      "title": title or slug, "open": open_count})
    return found


def spec_sections(wf, target_effort=None, root=None):
    """(ready_to_close, specs_without_tasks) computed from specs and task-file counts.

    Used when `tasks/` is missing entirely, where no task can be integrating.
    """
    spec_statuses = [(effort, meta.get("status").strip().lower())
                     for effort, _, meta in spec_files(wf, target_effort)]
    done_counts, open_counts = {}, {}
    done_dir, tasks_dir = os.path.join(wf, "done"), os.path.join(wf, "tasks")
    for base, counter in ((done_dir, done_counts), (tasks_dir, open_counts)):
        for path in task_files(base, root=root):
            if not TASK_FILE_RE.match(os.path.basename(path)):
                continue
            effort = dir_effort(base, path) or read_fields(path).get("effort")
            if effort:
                counter[effort] = counter.get(effort, 0) + 1
    return closeout_sections(spec_statuses, open_counts, done_counts, set())


def collect_queue(root, wf, target_effort=None):
    """Gather queue state across the working tree and (tracked mode) git branches.

    In local docs mode the docs live on disk only: branch trees never carry
    them, so no branch scanning informs the queue. A task counts as started
    from its on-disk Status, or from a task branch existing at all."""
    tasks_dir, done_dir = os.path.join(wf, "tasks"), os.path.join(wf, "done")
    tree = tree_info(root)
    research = [] if target_effort else open_research(root, wf)
    stale = [] if target_effort else stale_worktrees(root, wf)
    if not os.path.isdir(tasks_dir):
        closeable, unplanned = spec_sections(wf, target_effort, root=root)
        return {"missing_tasks_dir": True, "tree": tree, "open_research": research,
                "ready": [], "started": [], "stackable": [], "block_tasks": {},
                "block_numbers": {}, "blockers": [], "task_count": 0, "blocked_count": 0,
                "waiting": 0, "integrating": [], "duplicates": [], "overlaps": [],
                "unarchived": [], "ready_to_close": closeable,
                "specs_without_tasks": unplanned, "resource_overlaps": [],
                "stale_worktrees": stale, "missing_proof": []}
    # Blockers archived under done/ are finished and never block.
    archived = set()
    for path in task_files(done_dir, root=root):
        m = TASK_FILE_RE.match(os.path.basename(path))
        if not m:
            continue
        effort = read_fields(path).get("effort") or dir_effort(done_dir, path)
        if not effort:
            continue
        archived.add(task_ref(effort, norm_number(m.group(1))))

    current = tree["branch"]
    main = tree["main"]
    head_oid = (git_out(root, "rev-parse", "--verify", "--quiet", "HEAD^{commit}") or "").strip() or None
    all_spec_entries = spec_files(wf)
    all_spec_meta = {effort: meta for effort, _, meta in all_spec_entries}
    spec_entries = [entry for entry in all_spec_entries
                    if not target_effort or entry[0] == target_effort]
    spec_statuses = [(effort, meta.get("status").strip().lower())
                     for effort, _, meta in spec_entries]
    done_counts = {}
    for path in task_files(done_dir, root=root):
        if not TASK_FILE_RE.match(os.path.basename(path)):
            continue
        effort = dir_effort(done_dir, path) or read_fields(path).get("effort")
        if effort:
            done_counts[effort] = done_counts.get(effort, 0) + 1
    open_file_counts = {}
    for path in task_files(tasks_dir, root=root):
        if not TASK_FILE_RE.match(os.path.basename(path)):
            continue
        effort = dir_effort(tasks_dir, path)
        if not effort:
            effort = read_fields(path).get("effort")
        if effort:
            open_file_counts[effort] = open_file_counts.get(effort, 0) + 1
    local_mode = docs_mode(wf) == "local"
    # Branch names are still useful metadata in local mode (a task branch means
    # someone started the task), but no docs are ever read from git trees:
    # they live on disk only.
    all_refs = list_branch_refs(root)
    oid_by_ref = {}
    for refname, b_name, oid, is_local in all_refs:
        oid_by_ref.setdefault(refname, oid)
        if is_local:
            oid_by_ref.setdefault(b_name, oid)
        elif refname.startswith("refs/remotes/"):
            oid_by_ref.setdefault(refname[len("refs/remotes/"):], oid)

    def ref_oid(name):
        for candidate in (name, "origin/" + name):
            if candidate in oid_by_ref:
                return candidate, oid_by_ref[candidate]
        resolved = resolve_branch(root, name)
        if resolved:
            oid = (git_out(root, "rev-parse", "--verify", "--quiet",
                           "--end-of-options", resolved + "^{commit}") or "").strip()
            if oid:
                oid_by_ref[resolved] = oid
                return resolved, oid
        return None, None

    done_cache = {}
    tree_cache = {}
    ancestor_cache = {}

    landed_main = set()
    if not local_mode and main and current != main:
        _, main_oid = ref_oid(main)
        if main_oid:
            batch_done_by_commit(root, [main_oid], done_cache, tree_cache)
            landed_main = set(done_cache.get(main_oid, ()))
            archived |= landed_main

    hidden_efforts = set()
    integrating_elsewhere_efforts = set()
    integrating = []
    integration_landed = {}
    skip_branches = set()
    wt_by_branch = {
        entry["branch"][len("refs/heads/"):]: entry["path"]
        for entry in worktree_entries(root)
        if (entry.get("branch") or "").startswith("refs/heads/")
    }
    for effort, _, s_meta in (() if local_mode else all_spec_entries):
        integration = s_meta.get("integration branch").strip()
        if not integration or (integration.startswith("<") and integration.endswith(">")):
            continue
        ref, int_oid = ref_oid(integration)
        if ref is None or not int_oid:
            continue
        match = TASK_BRANCH_RE.match(current) if current else None
        if current == integration or (match is not None and match.group(1) == effort):
            if not target_effort or effort == target_effort:
                batch_done_by_commit(root, [int_oid], done_cache, tree_cache)
                for carried in done_cache.get(int_oid, ()):
                    if carried.split("/", 1)[0] == effort:
                        archived.add(carried)
                        integration_landed.setdefault(carried, integration)
                skip_branches.update((integration, ref))
        else:
            integrating_elsewhere_efforts.add(effort)
            if not target_effort or effort == target_effort:
                done_count, open_count = branch_effort_counts(root, ref, effort)
                integrating.append({"effort": effort, "branch": integration,
                                    "worktree": wt_by_branch.get(integration),
                                    "archived": done_count, "open": open_count})
                hidden_efforts.add(effort)
    # Scan local open task files first so we only inspect git blobs for live open tasks.
    local_tasks = []
    open_refs = set()
    base_branches_needed = []
    for path in task_files(tasks_dir, root=root):
        name = os.path.basename(path)
        m = TASK_FILE_RE.match(name)
        if not m:
            sys.stderr.write("Warning: ignoring task with invalid filename: %s\n" % name)
            continue
        number = norm_number(m.group(1))
        lines = read_lines(path)
        meta = read_fields(path, lines=lines)
        effort = meta.get("effort") or dir_effort(tasks_dir, path) or "none"
        if not SLUG_RE.match(effort):
            sys.stderr.write("Warning: %s has an invalid effort reference; using default priority\n" % name)
            effort = "none"
        if target_effort and effort != target_effort:
            continue
        if effort in hidden_efforts:
            continue
        status = meta.get("status").lower()
        if status in ("done", "completed", "archived"):
            continue
        ref = task_ref(effort, number)
        open_refs.add(ref)
        base_branch = meta.get("base branch").strip()
        if base_branch and not (base_branch.startswith("<") and base_branch.endswith(">")):
            base_branches_needed.append(base_branch)
        ticked = unticked = 0
        for _, line in visible_lines(lines):
            text = line.strip()
            if UNTICKED_RE.match(text):
                unticked += 1
            elif CHECKLIST_RE.match(text):
                ticked += 1
        complete = bool(ticked) and not unticked
        local_tasks.append((path, name, number, meta, effort, status, ref, base_branch,
                            complete, len(lines)))

    # Collect potential unlanded blocker refs referenced by open tasks (for stackable PRs).
    blocker_refs_needed = set()
    for _, _, _, meta, effort, status, ref, _, _, _ in local_tasks:
        if ref in landed_main or ref in integration_landed or status in ("active", "paused", "blocked"):
            continue
        spec_raw = all_spec_meta[effort].get("blocked by") if effort in all_spec_meta else ""
        if spec_raw:
            try:
                for token, _ in parse_blockers(spec_raw, allow_bare_effort=True):
                    if token.startswith("effort:"):
                        continue
                    target = resolve_ref(token, effort)
                    if target not in archived:
                        blocker_refs_needed.add(target)
            except BlockerError:
                pass
        raw = meta.get("blocked by")
        if raw:
            try:
                for token, _ in parse_blockers(raw):
                    if token.startswith("effort:"):
                        continue
                    target = resolve_ref(token, effort)
                    if target not in archived:
                        blocker_refs_needed.add(target)
            except BlockerError:
                pass
    relevant_task_refs = (open_refs - landed_main - set(integration_landed)) | blocker_refs_needed
    branches = {}
    task_branch_candidates = []
    other_branch_oids = []
    for refname, b_name, oid, _ in all_refs:
        if b_name not in skip_branches:
            other_branch_oids.append(oid)
        m = TASK_BRANCH_RE.match(b_name)
        if not m or b_name == current:
            continue
        b_ref = task_ref(m.group(1), norm_number(m.group(2)))
        if b_ref not in relevant_task_refs:
            continue
        branches.setdefault(b_ref, []).append((refname, b_name, oid))
        task_branch_candidates.append((b_ref, b_name, oid))

    base_oid_by_name = {}
    for b_name in dict.fromkeys(base_branches_needed):
        _, b_oid = ref_oid(b_name)
        if b_oid:
            base_oid_by_name[b_name] = b_oid
            other_branch_oids.append(b_oid)

    if local_tasks and not local_mode:
        batch_done_by_commit(root, other_branch_oids, done_cache, tree_cache)

    if local_mode:
        branch_status_cache = {}
        for b_ref, b_name, _ in task_branch_candidates:
            branch_status_cache[(b_ref, b_name)] = "active"
    else:
        branch_status_cache = batch_branch_task_statuses(root, task_branch_candidates, done_cache)
    finished_branches = {}
    live_branches = {}
    for b_ref, candidates in branches.items():
        kept = []
        for refname, b_name, oid in candidates:
            b_status = branch_status_cache[(b_ref, b_name)]
            if b_status == "finished" and is_ancestor_commit(root, oid, head_oid, ancestor_cache):
                continue
            kept.append((refname, b_name, oid))
            if b_status == "finished" and b_ref not in finished_branches and b_name not in skip_branches:
                finished_branches[b_ref] = b_name
        if kept:
            live_branches[b_ref] = kept

    archived_branch = {}
    if local_tasks and not local_mode:
        for _, b_name, oid, _ in all_refs:
            if b_name in skip_branches:
                continue
            carried = done_cache.get(oid, ())
            if not carried:
                continue
            relevant_carried = [c for c in carried if c in open_refs and c not in archived]
            if not relevant_carried:
                continue
            if is_ancestor_commit(root, oid, head_oid, ancestor_cache):
                continue
            for c in relevant_carried:
                archived_branch.setdefault(c, b_name)

    ready, started, stackable = [], [], []
    unarchived = []
    block_tasks, block_numbers = {}, {}
    task_count = len(local_tasks)
    blocked_count = waiting = 0
    specs = {}

    def record(blocker, ref, number):
        block_tasks.setdefault(blocker, []).append(ref)
        block_numbers.setdefault(blocker, []).append(int(number))

    def is_effort_satisfied(eff):
        if eff in integrating_elsewhere_efforts:
            return False
        if eff in all_spec_meta:
            return all_spec_meta[eff].get("status", "").strip().lower() == "done"
        has_done = (done_counts.get(eff, 0) > 0) or any(
            r.startswith(eff + "/") for r in archived
        )
        has_open = open_file_counts.get(eff, 0) > 0
        return bool(has_done and not has_open)

    for path, name, number, meta, effort, status, ref, base_branch, complete, _ in local_tasks:
        title = meta.title or meta.get("task") or "Untitled"
        if complete:
            # Listed once, under "Checklist complete, not archived"; when it is
            # in progress it is marked there instead of duplicated into the
            # In progress section.
            unarchived.append((int(number), ref, title, status))

        if ref in landed_main:
            started.append((STARTED_ORDER["landed"], int(number), ref, title, "landed", main, effort))
            continue
        if ref in integration_landed:
            started.append((STARTED_ORDER["landed"], int(number), ref, title, "landed",
                            integration_landed[ref], effort))
            continue

        branch = None
        if status not in ("active", "paused", "blocked"):
            if ref in finished_branches:
                status, branch = "finished", finished_branches[ref]
            elif ref in archived_branch:
                status, branch = "finished", archived_branch[ref]
            elif ref in live_branches:
                branch = live_branches[ref][0][1]
                status = branch_status_cache[(ref, branch)]
        if status in STARTED_ORDER and not complete:
            started.append((STARTED_ORDER[status], int(number), ref, title, status, branch, effort))
            if status == "blocked":
                blocked_count += 1
            continue
        if status in STARTED_ORDER:
            # A complete in-progress task is listed once, under "Checklist
            # complete, not archived", marked as in progress.
            if status == "blocked":
                blocked_count += 1
            continue
        if complete:
            continue

        stacked_done = set()
        if base_branch and base_branch in base_oid_by_name:
            stacked_done = done_cache.get(base_oid_by_name[base_branch], set())

        blocked = False
        open_refs_needed = []
        spec_blocked_raw = all_spec_meta[effort].get("blocked by") if effort in all_spec_meta else ""
        if spec_blocked_raw:
            try:
                for token, _ in parse_blockers(spec_blocked_raw, allow_bare_effort=True):
                    if token.startswith("effort:"):
                        slug = token[len("effort:"):]
                        if not is_effort_satisfied(slug) and slug not in open_refs_needed:
                            open_refs_needed.append(slug)
                    else:
                        target = resolve_ref(token, effort)
                        if target not in archived and target not in stacked_done and target not in open_refs_needed:
                            open_refs_needed.append(target)
            except BlockerError:
                blocked = True
                record("(malformed spec Blocked by field)", ref, number)

        raw = meta.get("blocked by")
        if not raw:
            blocked = True
            record("(missing Blocked by field)", ref, number)
        else:
            try:
                for token, _ in parse_blockers(raw):
                    if token.startswith("effort:"):
                        slug = token[len("effort:"):]
                        if not is_effort_satisfied(slug) and slug not in open_refs_needed:
                            open_refs_needed.append(slug)
                    else:
                        target = resolve_ref(token, effort)
                        if target not in archived and target not in stacked_done and target not in open_refs_needed:
                            open_refs_needed.append(target)
            except BlockerError:
                blocked = True
                sys.stderr.write("Warning: %s has malformed Blocked by: %s\n" % (name, raw))
                record("(malformed Blocked by field)", ref, number)
        for target in open_refs_needed:
            record(target, ref, number)
        if open_refs_needed:
            blocked = True
            if all("/" in t and t in finished_branches for t in open_refs_needed):
                stackable.append((ref, [finished_branches[t] for t in open_refs_needed]))
        if blocked:
            blocked_count += 1
            waiting += 1
            continue
        priority, rank, goal = spec_info(wf, effort, specs)
        rel_path = os.path.relpath(path, root).replace(os.sep, "/")
        branch_name = "%s/%s" % (effort, name[:-3])
        files_list = parse_task_files_field(root, meta.get("files"))
        delivers = meta.get("delivers", "").strip()
        task = {"task": ref, "number": int(number), "title": title, "effort": effort,
                "priority": priority, "goal": goal, "delivers": delivers,
                "check": meta.get("check") or "(not specified)",
                "path": rel_path, "branch": branch_name, "files": files_list,
                "resources": parse_resources(meta.get("resources")),
                "start_command": "flow-implement " + ref}
        if meta.get("executor"):
            task["executor"] = meta.get("executor")
        ready.append((rank, int(number), len(ready), ref, task))
    ready.sort(key=lambda item: item[:3])
    started.sort(key=lambda item: (item[0], item[6], item[1]))
    blockers = sorted(block_tasks, key=lambda b: (-len(block_tasks[b]), b.encode("utf-8")))

    claims = {}
    for _, b_name, oid, _ in all_refs:
        m = TASK_BRANCH_RE.match(b_name)
        if not m:
            continue
        ref = task_ref(m.group(1), norm_number(m.group(2)))
        if target_effort and m.group(1) != target_effort:
            continue
        if ref not in open_refs:
            continue
        if b_name != current and branch_status_cache.get((ref, b_name)) == "finished" and is_ancestor_commit(root, oid, head_oid, ancestor_cache):
            continue
        claims.setdefault(ref, set()).add(b_name)
    duplicates = [(ref, sorted(names)) for ref, names in claims.items() if len(names) >= 2]
    duplicates.sort(key=lambda item: (-len(item[1]), item[0]))
    unarchived.sort(key=lambda item: (item[0], item[1]))
    overlap_participants = [item[4] for item in ready]
    # In-progress tasks join the overlap analysis with what they actually
    # changed on their task branch, not just their declared Files: a ready
    # task touching the same paths means a merge collision waiting to happen.
    started_files = {}
    for path, name, number, meta, effort, status, ref, base_branch, complete, _ in local_tasks:
        if status not in ("active", "paused", "blocked"):
            continue
        files = list(parse_task_files_field(root, meta.get("files")))
        started_files[ref] = files
    for item in started:
        st_order, st_number, st_ref, st_title, st_status, st_branch, st_effort = item
        if st_status not in ("active", "paused", "blocked"):
            continue
        files = started_files.get(st_ref)
        if files is None:
            continue
        branch_for_diff = st_branch
        if branch_for_diff is None and current:
            cur_m = TASK_BRANCH_RE.match(current)
            if cur_m and task_ref(cur_m.group(1), norm_number(cur_m.group(2))) == st_ref:
                branch_for_diff = "HEAD"
        if branch_for_diff:
            base_sha = ""
            for path, name, number, meta, effort, status, ref, base_branch, complete, _ in local_tasks:
                if ref == st_ref:
                    base_sha = meta.get("base commit").strip()
                    break
            if base_sha and SHA_RE.match(base_sha):
                diff = git_out(root, "diff", "--name-only", "%s...%s" % (base_sha, branch_for_diff))
                if diff:
                    for changed in diff.splitlines():
                        changed = changed.strip()
                        if changed and changed not in files:
                            files.append(changed)
        overlap_participants.append({"task": st_ref, "files": files})
    overlaps = compute_file_overlaps(overlap_participants)
    resource_overlaps = compute_resource_overlaps([item[4] for item in ready])
    integrating_efforts = set(item["effort"] for item in integrating)
    closeable, unplanned = closeout_sections(spec_statuses, open_file_counts, done_counts,
                                             integrating_efforts)
    # Cheap hygiene signal: archived tasks missing proof records, so a bypassed
    # archive cannot stay silent forever (done/ problems are only warnings).
    missing_proof = []
    for path in task_files(done_dir, root=root):
        if not TASK_FILE_RE.match(os.path.basename(path)):
            continue
        lines = read_lines(path)
        meta = read_fields(path, lines=lines)
        spike = meta.get("task type").strip().lower() == "spike"
        if archive_proof_problems(visible_lines(lines), meta, spike=spike):
            eff = read_fields(path).get("effort") or dir_effort(done_dir, path) or "none"
            m = TASK_FILE_RE.match(os.path.basename(path))
            missing_proof.append(task_ref(eff, norm_number(m.group(1))))

    return {"missing_tasks_dir": False, "tree": tree, "open_research": research,
            "ready": ready, "started": started, "stackable": stackable,
            "block_tasks": block_tasks, "block_numbers": block_numbers, "blockers": blockers,
            "task_count": task_count, "blocked_count": blocked_count, "waiting": waiting,
            "integrating": integrating, "duplicates": duplicates, "overlaps": overlaps,
            "unarchived": [{"task": ref, "title": title, "status": st or None}
                           for _, ref, title, st in unarchived],
            "ready_to_close": closeable, "specs_without_tasks": unplanned,
            "resource_overlaps": resource_overlaps, "stale_worktrees": stale,
            "missing_proof": missing_proof}

def next_activity(state):
    """True when `next` has anything to say; `--brief` stays silent only when nothing does."""
    return bool(state["open_research"] or state["started"] or state["ready"]
                or state["waiting"] or state["integrating"] or state["unarchived"]
                or state["ready_to_close"] or state["specs_without_tasks"]
                or state["resource_overlaps"] or state["stale_worktrees"])


def json_sections(state, opts):
    """The newer `next` JSON keys; research and worktrees are tree-wide, so `--effort` omits them."""
    out = {}
    if opts["effort"] is None:
        out["open_research"] = state["open_research"]
    out["unarchived"] = state["unarchived"]
    out["ready_to_close"] = state["ready_to_close"]
    out["specs_without_tasks"] = state["specs_without_tasks"]
    out["resource_overlaps"] = state["resource_overlaps"]
    if opts["effort"] is None:
        out["stale_worktrees"] = state["stale_worktrees"]
    if state.get("missing_proof"):
        out["missing_proof"] = state["missing_proof"]
    return out


def text_sections(state, opts):
    """Text lines for research, unarchived tasks, closeable/unplanned specs, resources, worktrees."""
    out = []
    if state["open_research"]:
        out.append("Open research questions (continue with flow-grill):\n")
        for note in state["open_research"]:
            out.append("  %s — %s (%d open)\n" % (note["path"], note["title"], note["open"]))
    if state["unarchived"]:
        out.append("Checklist complete, not archived (record proof, then workflow task archive):\n")
        for item in state["unarchived"]:
            mark = " (in progress, this working tree)" if item.get("status") in ("active", "paused", "blocked") else ""
            out.append("  %s %s%s\n" % (item["task"], item["title"], mark))
    if state.get("missing_proof"):
        out.append("%d archived task(s) lack proof records: run workflow validate --audit\n"
                   % len(state["missing_proof"]))
    if state["ready_to_close"]:
        out.append("Ready to close (flow-close <effort>): %s\n" % ", ".join(state["ready_to_close"]))
    if state["specs_without_tasks"]:
        out.append("Specs without tasks (flow-break): %s\n" % ", ".join(state["specs_without_tasks"]))
    if state["resource_overlaps"]:
        out.append("Shared resources across ready tasks (run one at a time): %s\n" % ", ".join(
            "%s (%s)" % (item["resource"], ", ".join(item["tasks"]))
            for item in state["resource_overlaps"]))
    stale = state["stale_worktrees"]
    if stale:
        shown = stale if opts["all"] else stale[:5]
        line = "Stale worktrees (branch already merged; git worktree remove <path>): %s" % ", ".join(
            item["path"] for item in shown)
        if len(shown) < len(stale):
            line += " (+%d more)" % (len(stale) - len(shown))
        out.append(line + "\n")
    return out


def brief_sections(state):
    """`--brief` lines for the same sections, one line each."""
    lines = []
    if state["open_research"]:
        lines.append("Research: %s (continue with flow-grill)\n"
                     % ", ".join(note["path"] for note in state["open_research"]))
    if state["unarchived"]:
        lines.append("Unarchived: %s\n" % ", ".join(item["task"] for item in state["unarchived"]))
    if state["ready_to_close"]:
        lines.append("Close: %s\n" % ", ".join(state["ready_to_close"]))
    if state["specs_without_tasks"]:
        lines.append("Unplanned specs: %s\n" % ", ".join(state["specs_without_tasks"]))
    if state["resource_overlaps"]:
        lines.append("Resources: %s\n" % ", ".join(
            "%s (%s)" % (item["resource"], "+".join(item["tasks"]))
            for item in state["resource_overlaps"]))
    if state["stale_worktrees"]:
        lines.append("Stale worktrees: %d\n" % len(state["stale_worktrees"]))
    if state.get("missing_proof"):
        lines.append("Missing proof: %d archived task(s) — run workflow validate --audit\n"
                     % len(state["missing_proof"]))
    return lines


def cmd_next(args):
    opts, code = parse_common(args, NEXT_USAGE, ("all", "brief", "effort"))
    if code is not None:
        return code
    root = project_root()
    wf = os.path.join(root, ".workflow")
    if not os.path.isdir(wf):
        sys.stderr.write("Error: no .workflow directory at %s; run 'workflow init' first\n" % root)
        return 1
    as_json = opts["format"] == "json"
    share_local_docs(root)
    state = collect_queue(root, wf, opts["effort"])
    tree = state["tree"]
    header = tree_header(tree)
    if opts["brief"] and not as_json:
        handoff = os.path.isfile(os.path.join(wf, "HANDOFF.md"))
        if not (handoff or next_activity(state)):
            return 0
        lines = [header]
        if handoff:
            lines.append("Handoff: .workflow/HANDOFF.md present — read it and delete once absorbed.\n")
        lines.extend(brief_sections(state))
        if state["started"]:
            lines.append("Started: %s\n" % ", ".join(
                "%s [%s%s]" % (item[2], item[4], " @" + item[5] if item[5] else "")
                for item in state["started"]))
        if state["ready"]:
            ready_refs = [
                "%s [Executor: %s]" % (item[3], item[4]["executor"])
                if item[4].get("executor") else item[3]
                for item in state["ready"]
            ]
            lines.append("Ready (%d): %s\n" % (len(ready_refs), ", ".join(ready_refs)))
        if state["overlaps"]:
            lines.append("Overlaps: %s\n" % ", ".join(
                "%s (%s)" % (o["path"], "+".join(o["tasks"])) for o in state["overlaps"]))
        if state["waiting"]:
            lines.append("Waiting on dependencies: %d task(s)\n" % state["waiting"])
        if state["integrating"]:
            lines.append("Integrating elsewhere: %s\n" % ", ".join(
                "%s on %s" % (i["effort"], i["branch"]) for i in state["integrating"]))
        sys.stdout.write("".join(lines))
        return 0
    if state["missing_tasks_dir"]:
        if as_json:
            out = {"ready_count": 0, "task_count": 0, "blocked_count": 0, "ready_tasks": [],
                   "file_overlaps": [], "blockers": [], "in_progress": [],
                   "tree": tree, "integrating": [], "duplicate_claims": []}
            out.update(json_sections(state, opts))
            sys.stdout.write(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n")
        else:
            extra = "".join(text_sections(state, opts))
            sys.stdout.write(header + extra + "No tasks found.\n")
        return 0

    ready = state["ready"]
    started = state["started"]
    stackable = state["stackable"]
    block_tasks = state["block_tasks"]
    block_numbers = state["block_numbers"]
    shown_ready = ready if opts["all"] else ready[:5]
    shown_blockers = state["blockers"] if opts["all"] else state["blockers"][:5]
    shown_duplicates = state["duplicates"] if opts["all"] else state["duplicates"][:5]
    overlaps = state["overlaps"]
    integrating = state["integrating"]
    task_count = state["task_count"]
    blocked_count = state["blocked_count"]
    waiting = state["waiting"]

    if as_json:
        out = {"ready_count": len(ready), "task_count": task_count, "blocked_count": blocked_count,
               "ready_tasks": [item[4] for item in shown_ready],
               "file_overlaps": overlaps,
               "blockers": [{"dependency": b, "count": len(block_tasks[b]), "tasks": block_numbers[b]}
                            for b in shown_blockers],
               "in_progress": [{"task": item[2], "number": item[1], "effort": item[6], "title": item[3],
                                "status": item[4], "branch": item[5]} for item in started],
               "tree": tree, "integrating": integrating,
               "duplicate_claims": [{"task": ref, "branches": names} for ref, names in shown_duplicates]}
        out.update(json_sections(state, opts))
        drift = version_drift_line(root)
        if drift:
            out["version_drift"] = drift
        sys.stdout.write(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n")
        return 0

    color = colors_enabled(opts["no_color"])
    bold, dim, off = ("\033[1m", "\033[2m", "\033[0m") if color else ("", "", "")
    out = [header]
    out.extend(text_sections(state, opts))
    if task_count == 0 and not integrating:
        sys.stdout.write("".join(out) + "No tasks found.\n")
        return 0

    headings = (("paused", "Paused (resume before starting new work):"),
                ("blocked", "Needs replanning (Status: blocked; flow-break amend):"),
                ("active", "In progress:"))
    for st_name, heading in headings:
        rows = [item for item in started if item[4] == st_name]
        if rows:
            out.append("%s\n" % heading)
            for item in rows:
                where = "branch %s" % item[5] if item[5] else "this working tree"
                out.append("  %s%s%s %s (%s)\n" % (bold, item[2], off, item[3], where))
    landed_branches = []
    for item in started:
        if item[4] == "landed" and item[5] not in landed_branches:
            landed_branches.append(item[5])
    for landed_branch in landed_branches:
        out.append("Landed on %s, still open in this tree (merge %s into this branch):\n"
                   % (landed_branch, landed_branch))
        for item in started:
            if item[4] == "landed" and item[5] == landed_branch:
                out.append("  %s%s%s %s (branch %s)\n" % (bold, item[2], off, item[3], landed_branch))
    finished_rows = [item for item in started if item[4] == "finished"]
    if finished_rows:
        out.append("Finished on a branch, not landed yet:\n")
        for item in finished_rows:
            out.append("  %s%s%s %s (branch %s)\n" % (bold, item[2], off, item[3], item[5]))
    if task_count:
        if ready:
            if opts["all"]:
                out.append("%sReady tasks%s (%d):\n" % (bold, off, len(ready)))
            else:
                out.append("%sReady tasks%s (%d total; showing up to 5):\n" % (bold, off, len(ready)))
            shown_goal_efforts = set()
            for i, item in enumerate(shown_ready, 1):
                ref, task = item[3], item[4]
                out.append("%d) %s%s%s %s (priority: %s)\n" % (i, bold, ref, off, task["title"], task["priority"]))
                if task["goal"] != "(not specified)" and task["effort"] not in shown_goal_efforts:
                    out.append("   %sGoal:%s %s\n" % (dim, off, task["goal"]))
                    shown_goal_efforts.add(task["effort"])
                if task.get("delivers"):
                    out.append("   %sDelivers:%s %s\n" % (dim, off, task["delivers"]))
                if task.get("executor"):
                    out.append("   %sExecutor:%s %s\n" % (dim, off, task["executor"]))
                out.append("   %sCheck:%s %s\n" % (dim, off, task["check"]))
                out.append("   Start: flow-implement %s\n" % ref)
            if overlaps:
                shown_overlaps = overlaps if opts["all"] else overlaps[:5]
                out.append("Shared files across ready tasks (serialize or coordinate): %s\n" % (
                    ", ".join("%s (%s)" % (o["path"], ", ".join(o["tasks"])) for o in shown_overlaps)))
        else:
            out.append("No ready tasks.\n")
    if waiting:
        out.append("Waiting on dependencies: %d task(s); top blockers: %s\n" % (
            waiting, ", ".join("%s (%d)" % (b, len(block_tasks[b])) for b in shown_blockers)))
        if stackable:
            out.append("Stackable under pr (blockers finished on branch): %s\n" % (
                ", ".join("%s (on %s)" % (r, ", ".join(bs)) for r, bs in stackable)))
    if integrating:
        out.append("Integrating on another branch (run next there):\n")
        for item in integrating:
            if item.get("worktree"):
                out.append("  %s on %s (%s): %d archived, %d open\n" % (
                    item["effort"], item["branch"], item["worktree"], item["archived"], item["open"]))
            else:
                out.append("  %s on %s: %d archived, %d open\n" % (
                    item["effort"], item["branch"], item["archived"], item["open"]))
    if shown_duplicates:
        out.append("Several branches claim one task (keep one; rename retries to "
                   "attempt/<effort>-<NN>): %s\n" % ", ".join(
                       "%s (%d)" % (ref, len(names)) for ref, names in shown_duplicates))
    drift = version_drift_line(root)
    if drift:
        out.append("Warning: %s\n" % drift)
    sys.stdout.write("".join(out))
    return 0


TASK_USAGE = """workflow task - manage task lifecycle state transitions

Usage: workflow task start <task>
       workflow task show <task>
       workflow task archive <task> [--format text|json]
       workflow task land <task> [--cleanup] [--format text|json]
       workflow task <subcommand> --help

Subcommands:
  start    record current HEAD as Base commit, set Status: active,
           and update matching spec to in progress
  show     read-only: print a task's fields, Status, proof lines, and
           whether `task archive` would pass now
  archive  verify checkboxes and task proof, remove Status and Base branch,
           move task to .workflow/done/<effort>/, and validate
  land     atomically merge an archived task branch onto its target branch

No subcommand ever commits; file moves and field edits are working-tree
changes you commit yourself.
"""

TASK_START_USAGE = """workflow task start - activate a task and record base commit

Usage: workflow task start <task>

Records the current git HEAD as Base commit, sets Status to active,
and updates the matching spec to 'in progress' if it was proposed or done.
Warns (without failing) when uncommitted files outside .workflow/ sit at the
Base commit, since flow-verify will review them as part of the task.
<task> can be <effort>/<NN>, <effort>/<NN>-<slug>.md, or a task file path.
A bare <NN> works when unambiguous across efforts.

Side effects: edits the task file (Base commit, Status) and the spec Status.
Never commits.
"""

TASK_ARCHIVE_USAGE = """workflow task archive - archive a completed task

Usage: workflow task archive <task>

Verifies all checklist items are ticked and the task proof: a `Check after`
or `Check waived` with a real result, a `Review:` outcome of
pass | blocked | skipped | waived (with base/reviewer detail for pass,
and a reason for skipped and waived), and no placeholder Base commit.
Spike tasks only need their checkboxes, `## Findings`, and a real Base commit.
Removes Status and Base branch, moves the task to .workflow/done/<effort>/,
removes an emptied tasks/<effort>/ directory, validates the resulting
repository state, and prints the flow-close hint when it archived the
effort's last open task. Refuses to overwrite existing archives.
<task> can be <effort>/<NN>, <effort>/<NN>-<slug>.md, or a task file path.
A bare <NN> works when unambiguous across efforts.

Side effects: removes the Status and Base branch fields in the archived copy,
moves the file into done/, and in local docs mode records the archive in
.workflow/done/.ledger. Never commits. --format json prints one machine-
readable object on stdout; exit codes are unchanged.
"""

TASK_SHOW_USAGE = """workflow task show - inspect one task, read-only

Usage: workflow task show <task> [--format text|json]

Prints the resolved path (open under tasks/ or archived under done/), the
task's header fields, its Status, the proof lines found in ## Progress, and
whether `workflow task archive` would pass now, with the same problem list
archive prints. Changes nothing.
<task> can be <effort>/<NN>, <effort>/<NN>-<slug>.md, or a task file path.
A bare <NN> works when unambiguous across efforts.
"""

TASK_LAND_USAGE = """workflow task land - atomically land an archived task branch

Usage: workflow task land <task> [--cleanup]

Acquires an exclusive lock at <git-common-dir>/workflow-land.lock, verifies
working tree cleanliness and that the target branch (Integration branch from
specs/<effort>.md, else main/master) is an ancestor of the task commit, and
creates a --no-ff merge on the target branch.

Works either from inside the task branch/worktree (after `workflow task archive`
and commit) or from the target branch when a unique local branch
<effort>/<NN>-<slug> has already archived the task.

Options:
  --cleanup   Remove the task worktree (when cwd is outside it) and delete the
              merged task branch
  --format TYPE  Output text (default) or one JSON object on stdout;
              exit codes are unchanged
  -h, --help  Show this help

When the merge in the target worktree fails, the merge is aborted so the
target is clean again; merge the target into the task branch, rerun Check,
and retry.
"""


def replace_file_atomically(path, new_content, mode=None):
    """Write new_content to a temporary file in the same directory and atomically replace path."""
    abs_path = os.path.abspath(path)
    dir_name = os.path.dirname(abs_path)

    if mode is None:
        if os.path.exists(abs_path):
            try:
                mode = stat.S_IMODE(os.stat(abs_path).st_mode)
            except OSError:
                pass
        else:
            try:
                current_umask = os.umask(0)
                os.umask(current_umask)
                mode = 0o666 & ~current_umask
            except Exception:
                mode = 0o644

    fd, temp_path = tempfile.mkstemp(prefix=".tmp_wf_", dir=dir_name)
    try:
        if mode is not None:
            if hasattr(os, "fchmod"):
                try:
                    os.fchmod(fd, mode)
                except OSError:
                    pass
            elif hasattr(os, "chmod"):
                try:
                    os.chmod(temp_path, mode)
                except OSError:
                    pass

        with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
            fh.write(new_content)
        os.replace(temp_path, abs_path)
    except Exception:
        if os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except OSError:
                pass
        raise


def resolve_task_file(root, arg):
    """Resolve a user-provided task reference to a path under .workflow/tasks.

    Accepts:
    - Relative or absolute path to the file
    - <effort>/<NN> (e.g. core/01 or core/1)
    - <effort>/<NN>-<slug>.md or <effort>/<NN>-<slug>
    - bare <NN> (e.g. 01 or 1) when unambiguous across all efforts

    Returns (task_path, effort, number).
    Raises ValueError with a user-facing error message on failure.
    """
    wf = os.path.join(root, ".workflow")
    tasks_dir = os.path.join(wf, "tasks")
    done_dir = os.path.join(wf, "done")

    if not os.path.isdir(tasks_dir):
        raise ValueError("no .workflow/tasks directory found at %s" % root)

    def _validate_task_path_and_effort(target_path, user_ref):
        if not is_lexical_subpath(target_path, tasks_dir) or not is_subpath(target_path, tasks_dir):
            raise ValueError("task '%s' resolves outside .workflow/tasks" % user_ref)
        bn = os.path.basename(target_path)
        m = TASK_FILE_RE.match(bn)
        if not m:
            raise ValueError("file '%s' does not match task filename pattern (e.g. 01-slug.md)" % bn)
        num = norm_number(m.group(1))
        eff = dir_effort(tasks_dir, target_path) or read_fields(target_path).get("effort") or ""
        eff = eff.strip()
        if not eff or not SLUG_RE.match(eff):
            raise ValueError("task '%s' has invalid effort slug '%s'" % (user_ref, eff) if eff else "task '%s' has missing effort slug" % user_ref)
        return target_path, eff, num

    candidate_paths = [
        arg,
        os.path.join(root, arg),
        os.path.join(wf, arg),
        os.path.join(tasks_dir, arg),
    ]
    for cp in candidate_paths:
        if os.path.isfile(cp):
            abs_p = os.path.abspath(cp)
            if not is_safe_path(abs_p, root):
                raise ValueError("path '%s' escapes project root" % arg)
            if is_lexical_subpath(abs_p, done_dir) or is_subpath(abs_p, done_dir):
                raise ValueError("task '%s' is already in .workflow/done (%s)" % (
                    arg, os.path.relpath(abs_p, root)))
            if is_lexical_subpath(abs_p, tasks_dir):
                return _validate_task_path_and_effort(abs_p, arg)
            if "/" in arg or arg.endswith(".md"):
                raise ValueError("task '%s' is not under .workflow/tasks" % arg)
    all_tasks = task_files(tasks_dir, root=root)
    matches = []

    clean_arg = arg.strip()
    if clean_arg.endswith("/"):
        clean_arg = clean_arg[:-1]

    for p in all_tasks:
        bn = os.path.basename(p)
        m = TASK_FILE_RE.match(bn)
        if not m:
            continue
        num = norm_number(m.group(1))
        eff = dir_effort(tasks_dir, p) or read_fields(p).get("effort") or ""
        base_no_ext = os.path.splitext(bn)[0]

        if "/" in clean_arg:
            parts = clean_arg.split("/", 1)
            arg_eff = parts[0]
            arg_rest = parts[1]
            if arg_eff == eff:
                if arg_rest in (bn, base_no_ext):
                    matches.append((p, eff, num))
                else:
                    rest_m = TASK_FILE_RE.match(arg_rest if arg_rest.endswith(".md") else arg_rest + ".md")
                    if rest_m and norm_number(rest_m.group(1)) == num:
                        matches.append((p, eff, num))
                    elif norm_number(arg_rest.split("-")[0].split(".")[0]) == num:
                        matches.append((p, eff, num))
        else:
            if clean_arg in (bn, base_no_ext):
                matches.append((p, eff, num))
            else:
                bare_m = TASK_FILE_RE.match(clean_arg if clean_arg.endswith(".md") else clean_arg + ".md")
                if bare_m and norm_number(bare_m.group(1)) == num:
                    matches.append((p, eff, num))
                elif norm_number(clean_arg.split("-")[0].split(".")[0]) == num:
                    matches.append((p, eff, num))

    if len(matches) == 1:
        p, _, _ = matches[0]
        return _validate_task_path_and_effort(p, arg)

    if len(matches) > 1:
        refs = [os.path.relpath(p, root) for p, _, _ in matches]
        raise ValueError("ambiguous task reference '%s': matches multiple tasks (%s)" % (
            arg, ", ".join(refs)))

    if os.path.isdir(done_dir):
        done_tasks = task_files(done_dir, root=root)
        for p in done_tasks:
            bn = os.path.basename(p)
            m = TASK_FILE_RE.match(bn)
            if not m:
                continue
            num = norm_number(m.group(1))
            eff = dir_effort(done_dir, p) or read_fields(p).get("effort") or ""
            base_no_ext = os.path.splitext(bn)[0]
            matched_done = False
            if "/" in clean_arg:
                parts = clean_arg.split("/", 1)
                if parts[0] == eff:
                    if parts[1] in (bn, base_no_ext):
                        matched_done = True
                    elif norm_number(parts[1].split("-")[0].split(".")[0]) == num:
                        matched_done = True
            else:
                if clean_arg in (bn, base_no_ext) or norm_number(clean_arg.split("-")[0].split(".")[0]) == num:
                    matched_done = True
            if matched_done:
                raise ValueError("task '%s' is already in .workflow/done (%s)" % (
                    arg, os.path.relpath(p, root)))

    raise ValueError("task '%s' not found under .workflow/tasks" % arg)


def set_task_fields(content, fields_to_set):
    """Update or insert header fields in markdown content while preserving unrelated lines."""
    lines = content.splitlines(keepends=True)
    newline = "\r\n" if lines and lines[0].endswith("\r\n") else "\n"

    fence = None
    in_comment = False

    field_lines = {}
    last_top_field_idx = -1
    title_idx = -1
    first_h2_idx = -1
    has_bullet = False
    has_bold = True

    for idx, line in enumerate(lines):
        if fence is not None:
            fence, _ = next_fence_state(fence, line)
            continue
        stripped_line, in_comment = strip_comments(line, in_comment)
        fence, is_delim = next_fence_state(None, stripped_line)
        if is_delim:
            continue

        s = stripped_line.strip()
        if not s:
            continue
        if TITLE_RE.match(s) and title_idx == -1:
            title_idx = idx
            continue
        if H2_RE.match(s) or s.startswith("##"):
            if first_h2_idx == -1:
                first_h2_idx = idx
            continue

        clean = s
        prefix = ""
        bulleted = False
        bm = BULLET_RE.match(clean)
        if bm:
            prefix = line[:line.find(bm.group(1))]
            clean = bm.group(1).strip()
            bulleted = True

        fm = BOLD_FIELD_RE.match(clean)
        bold_style = None
        if fm:
            key = fm.group(1).lower().rstrip(":").strip()
            bold_style = "bold_inside" if ":" in fm.group(1) else "bold_outside"
            has_bold = True
        else:
            fm = PLAIN_FIELD_RE.match(clean)
            if fm:
                key = fm.group(1).lower().rstrip(":").strip()
                bold_style = "plain"

        if bold_style is not None:
            # Only a header field line that is itself a bullet makes inserted
            # fields bullets; checklist items and body bullets must not count.
            if first_h2_idx == -1:
                if bulleted:
                    has_bullet = True
                last_top_field_idx = idx
            field_lines[key] = (idx, prefix, bold_style)

    to_insert = []
    for name, val in fields_to_set:
        key = name.lower()
        if key in field_lines:
            idx, prefix, bold_style = field_lines[key]
            if bold_style == "bold_inside":
                lines[idx] = "%s**%s:** %s%s" % (prefix, name, val, newline)
            elif bold_style == "bold_outside":
                lines[idx] = "%s**%s**: %s%s" % (prefix, name, val, newline)
            elif bold_style == "plain":
                lines[idx] = "%s%s: %s%s" % (prefix, name, val, newline)
            else:
                lines[idx] = "%s**%s:** %s%s" % (prefix, name, val, newline)
        else:
            to_insert.append((name, val))

    if to_insert:
        insert_prefix = "- " if has_bullet else ""
        formatted_inserts = []
        for name, val in to_insert:
            if has_bold:
                formatted_inserts.append("%s**%s:** %s%s" % (insert_prefix, name, val, newline))
            else:
                formatted_inserts.append("%s%s: %s%s" % (insert_prefix, name, val, newline))

        if last_top_field_idx != -1:
            ins_pos = last_top_field_idx + 1
            lines[ins_pos:ins_pos] = formatted_inserts
        elif first_h2_idx != -1:
            ins_pos = first_h2_idx
            lines[ins_pos:ins_pos] = formatted_inserts + [newline]
        elif title_idx != -1:
            ins_pos = title_idx + 1
            lines[ins_pos:ins_pos] = [newline] + formatted_inserts
        else:
            lines.extend(formatted_inserts)

    return "".join(lines)


def remove_field_from_content(content, field_name="status"):
    """Remove a header field from task content while preserving all other lines."""
    lines = content.splitlines(keepends=True)
    fence = None
    in_comment = False
    remove_indices = set()

    for idx, line in enumerate(lines):
        if fence is not None:
            fence, _ = next_fence_state(fence, line)
            continue
        stripped_line, in_comment = strip_comments(line, in_comment)
        fence, is_delim = next_fence_state(None, stripped_line)
        if is_delim:
            continue

        s = stripped_line.strip()
        if not s:
            continue
        if H2_RE.match(s) or s.startswith("##"):
            break

        clean = s
        bm = BULLET_RE.match(clean)
        if bm:
            clean = bm.group(1).strip()

        fm = BOLD_FIELD_RE.match(clean) or PLAIN_FIELD_RE.match(clean)
        if fm:
            key = fm.group(1).lower().rstrip(":").strip()
            if key == field_name.lower():
                remove_indices.add(idx)
                j = idx + 1
                while j < len(lines):
                    next_s = lines[j]
                    if next_s.startswith(("  ", "\t")) and next_s.strip():
                        remove_indices.add(j)
                        j += 1
                    else:
                        break

    if not remove_indices:
        return content

    out = []
    for idx, line in enumerate(lines):
        if idx in remove_indices:
            continue
        if line.strip() == "" and out and out[-1].strip() == "":
            continue
        out.append(line)

    return "".join(out)


def update_matching_spec_for_start(root, effort):
    """Advance matching spec to 'in progress' if currently proposed or done."""
    if not effort:
        return None, False
    if not SLUG_RE.match(effort):
        raise ValueError("invalid effort slug '%s'" % effort)

    wf = os.path.join(root, ".workflow")
    specs_dir = os.path.join(wf, "specs")
    if os.path.exists(specs_dir) and not is_subpath(specs_dir, wf):
        raise ValueError("specs directory resolves outside .workflow")

    spec_path = os.path.join(specs_dir, "%s.md" % effort)
    if not os.path.lexists(spec_path):
        return None, False

    if not is_lexical_subpath(spec_path, specs_dir) or not is_subpath(spec_path, specs_dir):
        raise ValueError("spec file '%s.md' resolves outside .workflow/specs" % effort)

    if not os.path.isfile(spec_path):
        return None, False

    meta = read_fields(spec_path)
    cur_status = meta.get("status", "").strip().lower()
    if cur_status in ("proposed", "done"):
        with open(spec_path, "r", encoding="utf-8", newline="") as fh:
            content = fh.read()
        new_content = set_task_fields(content, [("Status", "in progress")])
        replace_file_atomically(spec_path, new_content)
        return spec_path, True
    return spec_path, False


def task_start(task_arg):
    root = project_root()
    share_local_docs(root)
    wf = os.path.join(root, ".workflow")
    if not os.path.isdir(wf):
        sys.stderr.write("Error: no .workflow directory at %s; run 'workflow init' first\n" % root)
        return 1

    ready, out = git_result(root, "rev-parse", "--verify", "HEAD")
    if not ready or not out.strip():
        sys.stderr.write("Error: cannot determine HEAD commit (no git commits found)\n")
        sys.stderr.write("  Fix: Make an initial commit before starting tasks.\n")
        return 1
    head_sha = out.strip()

    try:
        task_path, effort, number = resolve_task_file(root, task_arg)
    except ValueError as e:
        sys.stderr.write("Error: %s\n" % str(e))
        return 1

    if not effort or not SLUG_RE.match(effort):
        sys.stderr.write("Error: invalid effort slug '%s'\n" % effort)
        return 1

    specs_dir = os.path.join(wf, "specs")
    if os.path.exists(specs_dir) and not is_subpath(specs_dir, wf):
        sys.stderr.write("Error: specs directory resolves outside .workflow\n")
        return 1

    spec_path = os.path.join(specs_dir, "%s.md" % effort)
    if os.path.lexists(spec_path):
        if not is_lexical_subpath(spec_path, specs_dir) or not is_subpath(spec_path, specs_dir):
            sys.stderr.write("Error: spec '%s.md' resolves outside .workflow/specs\n" % effort)
            return 1

    try:
        with open(task_path, "r", encoding="utf-8", newline="") as fh:
            original_content = fh.read()
    except OSError as e:
        sys.stderr.write("Error: failed to read task file: %s\n" % str(e))
        return 1

    new_content = set_task_fields(original_content, [
        ("Base commit", head_sha),
        ("Status", "active"),
    ])

    try:
        replace_file_atomically(task_path, new_content)
    except OSError as e:
        sys.stderr.write("Error: failed to update task file: %s\n" % str(e))
        return 1

    try:
        spec_path, spec_updated = update_matching_spec_for_start(root, effort)
    except Exception as e:
        try:
            replace_file_atomically(task_path, original_content)
        except OSError:
            pass
        sys.stderr.write("Error: failed to update spec '%s.md': %s\n" % (effort, str(e)))
        return 1

    ref = task_ref(effort, number)
    extra = ", spec: in progress" if spec_updated else ""
    sys.stdout.write("Started task %s (Base commit: %s, Status: active%s)\n" % (
        ref, head_sha[:10], extra))
    dirty = dirty_paths_outside_workflow(root)
    if dirty:
        sys.stderr.write("Warning: %d uncommitted file(s) outside .workflow at Base commit; "
                         "flow-verify will review them as part of this task. Commit or stash "
                         "earlier work first.\n" % dirty)
    return 0


def dirty_paths_outside_workflow(root):
    """Count of uncommitted paths `git status --porcelain` lists outside .workflow/."""
    status = git_out(root, "status", "--porcelain", "--untracked-files=all")
    if not status:
        return 0
    count = 0
    for line in status.splitlines():
        if len(line) < 4:
            continue
        sides = line[3:].split(" -> ")
        outside = False
        for path in sides:
            path = path.strip().strip('"')
            if path.startswith(".workflow/") or path == ".workflow":
                continue
            outside = True
        if outside:
            count += 1
    return count


def task_archive(task_arg, fmt="text"):
    root = project_root()
    share_local_docs(root)
    wf = os.path.join(root, ".workflow")
    if not os.path.isdir(wf):
        sys.stderr.write("Error: no .workflow directory at %s; run 'workflow init' first\n" % root)
        return 1


    def jout(ok, error=None, problems=None, extra=None, ref=None):
        if fmt != "json":
            return
        obj = {"ok": ok, "task": ref or task_arg, "action": "archive"}
        if error:
            obj["error"] = error
        if problems is not None:
            obj["problems"] = problems
        if extra:
            obj.update(extra)
        sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")

    try:
        task_path, effort, number = resolve_task_file(root, task_arg)
    except ValueError as e:
        jout(False, error=str(e))
        sys.stderr.write("Error: %s\n" % str(e))
        return 1
    ref = task_ref(effort, number)

    if not effort or not SLUG_RE.match(effort):
        sys.stderr.write("Error: invalid effort slug '%s'\n" % effort)
        return 1

    try:
        with open(task_path, "r", encoding="utf-8", newline="") as fh:
            original_content = fh.read()
    except OSError as e:
        sys.stderr.write("Error: failed to read task file: %s\n" % str(e))
        return 1

    try:
        source_mode = stat.S_IMODE(os.stat(task_path).st_mode)
    except OSError:
        source_mode = None

    lines = original_content.splitlines()
    shown = visible_lines(lines)

    meta = read_fields(task_path, lines=lines)
    is_spike = meta.get("task type").strip().lower() == "spike"
    problems = archive_proof_problems(shown, meta, spike=is_spike)
    review = progress_proofs(shown)["review"]
    if not problems and review and review["value"]:
        outcome, _detail = review_outcome(review["value"])
        if outcome == "blocked":
            problems.append((review["line"], "archived with Review: blocked",
                             "Fix the findings and re-review, record the user's waiver as "
                             "`Review: waived — <finding>; user, <YYYY-MM-DD>`, or keep the "
                             "task open with `Status: blocked` and a ## Blocked section "
                             "(flow-break amend) instead of archiving."))
    if problems:
        rel = os.path.relpath(task_path, root)
        jout(False, error="proof gate failed",
             problems=[{"file": rel, "line": ln, "message": msg, "fix": fix}
                       for ln, msg, fix in problems])
        for line, message, fix in problems:
            sys.stderr.write("Error: %s:%d: %s\n" % (rel, line, message))
            sys.stderr.write("  Fix: %s\n" % fix)
        return 1


    done_dir = os.path.join(wf, "done")
    if os.path.exists(done_dir) and not is_subpath(done_dir, wf):
        sys.stderr.write("Error: .workflow/done resolves outside .workflow\n")
        return 1

    dest_dir = os.path.join(done_dir, effort)
    if not is_lexical_subpath(dest_dir, done_dir):
        sys.stderr.write("Error: destination directory '%s' is not under .workflow/done\n" % os.path.relpath(dest_dir, root))
        return 1

    if os.path.exists(dest_dir) or os.path.islink(dest_dir):
        if not is_subpath(dest_dir, done_dir):
            sys.stderr.write("Error: destination directory '%s' resolves outside .workflow/done\n" % os.path.relpath(dest_dir, root))
            return 1

    dest_path = os.path.join(dest_dir, os.path.basename(task_path))
    if not is_lexical_subpath(dest_path, done_dir):
        sys.stderr.write("Error: destination path '%s' is not under .workflow/done\n" % os.path.relpath(dest_path, root))
        return 1

    if os.path.exists(dest_path) or os.path.islink(dest_path):
        if not is_subpath(dest_path, done_dir):
            sys.stderr.write("Error: destination path '%s' resolves outside .workflow/done\n" % os.path.relpath(dest_path, root))
            return 1
        sys.stderr.write("Error: destination file already exists: %s\n" % os.path.relpath(dest_path, root))
        sys.stderr.write("  Fix: Remove or rename the existing archive before archiving this task.\n")
        return 1

    updated_content = remove_field_from_content(original_content, "status")
    updated_content = remove_field_from_content(updated_content, "base branch")
    try:
        os.makedirs(dest_dir, exist_ok=True)
    except OSError as e:
        sys.stderr.write("Error: cannot create archive directory '%s': %s\n" % (os.path.relpath(dest_dir, root), str(e)))
        return 1

    if not is_subpath(dest_dir, done_dir):
        sys.stderr.write("Error: destination directory '%s' resolves outside .workflow/done\n" % os.path.relpath(dest_dir, root))
        return 1

    try:
        replace_file_atomically(dest_path, updated_content, mode=source_mode)
    except OSError as e:
        sys.stderr.write("Error: failed to write archive destination '%s': %s\n" % (os.path.relpath(dest_path, root), str(e)))
        return 1

    tasks_dir = os.path.join(wf, "tasks")
    task_parent = os.path.dirname(task_path)
    try:
        os.remove(task_path)
    except OSError as e:
        if os.path.exists(dest_path):
            try:
                os.remove(dest_path)
            except OSError:
                pass
        sys.stderr.write("Error: failed to remove original task file: %s\n" % str(e))
        return 1

    if is_lexical_subpath(task_parent, tasks_dir) and is_subpath(task_parent, tasks_dir):
        try:
            if not os.listdir(task_parent):
                os.rmdir(task_parent)
        except OSError:
            pass

    validator = Validator(root)
    validator.run()

    dest_rel = os.path.relpath(dest_path, root).replace(os.sep, "/")
    new_archive_issues = [i for i in validator.issues if i["file"] == dest_rel]
    if validator.errors > 0 or new_archive_issues:
        try:
            if os.path.exists(dest_path):
                os.remove(dest_path)
        except OSError:
            pass
        try:
            os.makedirs(task_parent, exist_ok=True)
            replace_file_atomically(task_path, original_content, mode=source_mode)
        except OSError:
            pass

        all_fail_issues = [i for i in validator.issues if i["severity"] == "ERROR" or i["file"] == dest_rel]
        jout(False, error="validation failed after archiving",
             problems=[{"file": item["file"], "line": item["line"],
                        "message": item["message"], "fix": item["suggestion"]}
                       for item in all_fail_issues])
        sys.stderr.write("Error: validation failed after archiving task (%d error(s)):\n" % len(all_fail_issues))
        for item in all_fail_issues:
            sys.stderr.write("  %s:%d: %s\n    Fix: %s\n" % (
                item["file"], item["line"], item["message"], item["suggestion"]))
        return 1

    if docs_mode(wf) == "local":
        try:
            ledger_record(root, wf, dest_rel)
        except OSError as e:
            # An archive the ledger cannot record would error on the next
            # validate as a manual move; fail the archive and put the task
            # back instead.
            try:
                if os.path.exists(dest_path):
                    os.remove(dest_path)
            except OSError:
                pass
            try:
                os.makedirs(task_parent, exist_ok=True)
                replace_file_atomically(task_path, original_content, mode=source_mode)
            except OSError:
                pass
            msg = "failed to record the archive in .workflow/done/.ledger: %s" % e
            sys.stderr.write("Error: %s\n" % msg)
            jout(False, error=msg, ref=ref)
            return 1
    archived_rel = os.path.relpath(dest_path, root)
    closing = effort_ready_to_close(wf, effort)
    jout(True, extra={"archived_to": archived_rel, "effort_close_ready": closing}, ref=ref)
    if fmt != "json":
        sys.stdout.write("Archived task %s to %s\n" % (ref, archived_rel))
        if closing:
            sys.stdout.write("Last open task of %s: run flow-close %s\n" % (effort, effort))
    return 0


def effort_ready_to_close(wf, effort):
    """True when the effort's spec is unfinished and no task file is left under tasks/."""
    spec_path = os.path.join(wf, "specs", effort + ".md")
    if not os.path.isfile(spec_path):
        return False
    status = read_fields(spec_path).get("status").strip().lower()
    if status == "done":
        return False
    tasks_dir = os.path.join(wf, "tasks")
    for path in task_files(tasks_dir):
        if not TASK_FILE_RE.match(os.path.basename(path)):
            continue
        task_effort = dir_effort(tasks_dir, path) or read_fields(path).get("effort")
        if task_effort == effort:
            return False
    return True


def resolve_archived_task_file(root, arg):
    """Resolve a user-provided task reference to a path under .workflow/done."""
    wf = os.path.join(root, ".workflow")
    done_dir = os.path.join(wf, "done")
    if not os.path.isdir(done_dir):
        raise ValueError("no .workflow/done directory found at %s" % root)

    def _validate_done_path_and_effort(target_path, user_ref):
        if not is_lexical_subpath(target_path, done_dir) or not is_subpath(target_path, done_dir):
            raise ValueError("task '%s' resolves outside .workflow/done" % user_ref)
        bn = os.path.basename(target_path)
        m = TASK_FILE_RE.match(bn)
        if not m:
            raise ValueError("file '%s' does not match task filename pattern (e.g. 01-slug.md)" % bn)
        num = norm_number(m.group(1))
        eff = dir_effort(done_dir, target_path) or read_fields(target_path).get("effort") or ""
        eff = eff.strip()
        if not eff or not SLUG_RE.match(eff):
            raise ValueError("task '%s' has invalid effort slug '%s'" % (user_ref, eff) if eff else "task '%s' has missing effort slug" % user_ref)
        return target_path, eff, num

    candidate_paths = [
        arg,
        os.path.join(root, arg),
        os.path.join(wf, arg),
        os.path.join(done_dir, arg),
    ]
    for cp in candidate_paths:
        if os.path.isfile(cp):
            abs_p = os.path.abspath(cp)
            if not is_safe_path(abs_p, root):
                raise ValueError("path '%s' escapes project root" % arg)
            if is_lexical_subpath(abs_p, done_dir):
                return _validate_done_path_and_effort(abs_p, arg)

    all_done = task_files(done_dir, root=root)
    matches = []
    clean_arg = arg.strip()
    if clean_arg.endswith("/"):
        clean_arg = clean_arg[:-1]

    for p in all_done:
        bn = os.path.basename(p)
        m = TASK_FILE_RE.match(bn)
        if not m:
            continue
        num = norm_number(m.group(1))
        eff = dir_effort(done_dir, p) or read_fields(p).get("effort") or ""
        base_no_ext = os.path.splitext(bn)[0]
        if "/" in clean_arg:
            parts = clean_arg.split("/", 1)
            arg_eff, arg_rest = parts[0], parts[1]
            if arg_eff == eff:
                if arg_rest in (bn, base_no_ext):
                    matches.append((p, eff, num))
                else:
                    rest_m = TASK_FILE_RE.match(arg_rest if arg_rest.endswith(".md") else arg_rest + ".md")
                    if rest_m and norm_number(rest_m.group(1)) == num:
                        matches.append((p, eff, num))
                    elif norm_number(arg_rest.split("-")[0].split(".")[0]) == num:
                        matches.append((p, eff, num))
        else:
            if clean_arg in (bn, base_no_ext):
                matches.append((p, eff, num))
            else:
                bare_m = TASK_FILE_RE.match(clean_arg if clean_arg.endswith(".md") else clean_arg + ".md")
                if bare_m and norm_number(bare_m.group(1)) == num:
                    matches.append((p, eff, num))
                elif norm_number(clean_arg.split("-")[0].split(".")[0]) == num:
                    matches.append((p, eff, num))

    if len(matches) == 1:
        return _validate_done_path_and_effort(matches[0][0], arg)
    if len(matches) > 1:
        refs = [os.path.relpath(p, root) for p, _, _ in matches]
        raise ValueError("ambiguous archived task reference '%s': matches multiple tasks (%s)" % (
            arg, ", ".join(refs)))
    raise ValueError("task '%s' not found under .workflow/done" % arg)


def task_show(task_arg, fmt="text"):
    """Read-only inspection: resolved path, fields, proofs, archive readiness."""
    root = project_root()
    share_local_docs(root)
    wf = os.path.join(root, ".workflow")
    if not os.path.isdir(wf):
        sys.stderr.write("Error: no .workflow directory at %s; run 'workflow init' first\n" % root)
        return 1

    path = effort = number = None
    archived = False
    try:
        path, effort, number = resolve_task_file(root, task_arg)
    except ValueError as open_err:
        try:
            path, effort, number = resolve_archived_task_file(root, task_arg)
            archived = True
        except ValueError:
            sys.stderr.write("Error: %s\n" % str(open_err))
            return 1

    ref = task_ref(effort, number)
    lines = read_lines(path)
    shown = visible_lines(lines)
    meta = read_fields(path, lines=lines)
    is_spike = meta.get("task type").strip().lower() == "spike"
    problems = [] if archived else archive_proof_problems(shown, meta, spike=is_spike)
    proofs = progress_proofs(shown)
    rel = os.path.relpath(path, root).replace(os.sep, "/")

    if fmt == "json":
        obj = {"ok": not problems, "task": ref, "action": "show", "path": rel,
               "archived": archived, "status": meta.get("status") or None,
               "fields": {k: v for k, v in sorted(meta.field.items())},
               "proofs": {k: (p["value"] if p else None) for k, p in sorted(proofs.items())},
               "archive_ready": not problems,
               "problems": [{"file": rel, "line": ln, "message": msg, "fix": fix}
                            for ln, msg, fix in problems]}
        sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")
        return 0

    out = ["%s (%s, %s)\n" % (ref, rel, "archived" if archived else "open")]
    title = meta.title or meta.get("task") or "Untitled"
    out.append("Title: %s\n" % title)
    for key in sorted(meta.field):
        out.append("%s: %s\n" % (key.capitalize(), meta.field[key]))
    if not meta.field.get("status"):
        out.append("Status: (none — not started)\n")
    out.append("Proof lines:\n")
    for key in ("check after", "check waived", "review"):
        proof = proofs[key]
        if proof and proof["value"]:
            out.append("  %s: %s (line %d)\n" % (key, proof["value"], proof["line"]))
        else:
            out.append("  %s: (missing)\n" % key)
    if archived:
        out.append("Already archived; the archive gate no longer applies.\n")
    elif problems:
        out.append("task archive would fail now:\n")
        for ln, msg, fix in problems:
            out.append("  %s:%d: %s\n    Fix: %s\n" % (rel, ln, msg, fix))
    else:
        out.append("task archive would pass now.\n")
    sys.stdout.write("".join(out))
    return 0


def task_land(task_arg, cleanup=False, fmt="text"):
    root = project_root()
    share_local_docs(root)
    wf = os.path.join(root, ".workflow")
    if not os.path.isdir(wf):
        sys.stderr.write("Error: no .workflow directory at %s; run 'workflow init' first\n" % root)
        return 1

    def jout(ok, error=None, extra=None, ref=None):
        if fmt != "json":
            return
        obj = {"ok": ok, "task": ref or task_arg, "action": "land"}
        if error:
            obj["error"] = error
        if extra:
            obj.update(extra)
        sys.stdout.write(json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n")

    ok_git, in_wt = git_result(root, "rev-parse", "--is-inside-work-tree")
    if not ok_git or in_wt.strip() != "true":
        sys.stderr.write("Error: task land requires a git repository\n")
        return 1

    dirty = git_out(root, "status", "--porcelain", "--untracked-files=normal")
    if dirty is None:
        sys.stderr.write("Error: failed to inspect git status in %s\n" % root)
        return 1
    if dirty.strip():
        sys.stderr.write("Error: working tree has uncommitted changes; commit or stash them before landing\n")
        return 1

    current = current_branch(root)
    wt_by_branch = {
        entry["branch"][len("refs/heads/"):]: entry["path"]
        for entry in worktree_entries(root)
        if (entry.get("branch") or "").startswith("refs/heads/")
    }

    source_branch = None
    source_oid = None
    source_wt = None
    effort = number = title = None
    spec_meta = None

    local_mode = docs_mode(wf) == "local"

    try:
        done_path, effort, number = resolve_archived_task_file(root, task_arg)
        ref = task_ref(effort, number)
        tasks_dir = os.path.join(wf, "tasks")
        for p in task_files(tasks_dir, root=root):
            m = TASK_FILE_RE.match(os.path.basename(p))
            if not m:
                continue
            p_eff = dir_effort(tasks_dir, p) or read_fields(p).get("effort") or ""
            if p_eff == effort and norm_number(m.group(1)) == number:
                sys.stderr.write("Error: task %s is both archived (%s) and still open (%s); remove the duplicate first\n"
                                 % (ref, os.path.relpath(done_path, root), os.path.relpath(p, root)))
                return 1
        meta = read_fields(done_path)
        title = meta.title or meta.get("task") or "Untitled"
        spec_path = os.path.join(wf, "specs", effort + ".md")
        if os.path.isfile(spec_path):
            spec_meta = read_fields(spec_path)
        if local_mode:
            # Nothing about the docs comes from git trees in local mode: the
            # archive is on disk, so the source is the task branch itself —
            # found by name, or the current branch inside the task worktree.
            cur_match = TASK_BRANCH_RE.match(current) if current else None
            if cur_match and cur_match.group(1) == effort and norm_number(cur_match.group(2)) == number:
                source_branch = current
                source_oid = (git_out(root, "rev-parse", "--verify", "HEAD^{commit}") or "").strip()
                source_wt = root
            else:
                found = []
                listing = git_out(root, "for-each-ref", "--format=%(refname:short)\t%(objectname)",
                                  "refs/heads/%s/" % effort) or ""
                for row in listing.splitlines():
                    if "\t" not in row:
                        continue
                    b_name, b_oid = row.split("\t", 1)
                    bm = TASK_BRANCH_RE.match(b_name)
                    if bm and bm.group(1) == effort and norm_number(bm.group(2)) == number:
                        found.append((b_name, b_oid.strip()))
                if len(found) > 1:
                    sys.stderr.write("Error: multiple local branches match %s: %s\n"
                                     % (ref, ", ".join(b for b, _ in found)))
                    jout(False, error="multiple source branches", ref=ref)
                    return 1
                if found:
                    source_branch, source_oid = found[0]
                    source_wt = wt_by_branch.get(source_branch)
                else:
                    sys.stderr.write("Error: no task branch <%s/%02d-<slug>> exists for %s; "
                                     "land it from the task worktree or name the branch after the task\n"
                                     % (effort, int(number), ref))
                    jout(False, error="no task branch", ref=ref)
                    return 1
            if not source_oid:
                sys.stderr.write("Error: cannot determine the source commit\n")
                jout(False, error="no source commit", ref=ref)
                return 1
        else:
            source_oid = (git_out(root, "rev-parse", "--verify", "HEAD^{commit}") or "").strip()
            if not source_oid:
                sys.stderr.write("Error: cannot determine HEAD commit\n")
                return 1
            source_branch = current
            source_wt = root
    except ValueError as done_err:
        try:
            _, effort, number = resolve_task_file(root, task_arg)
        except ValueError as open_err:
            sys.stderr.write("Error: %s\n" % str(open_err if "ambiguous" in str(open_err) else done_err))
            return 1
        ref = task_ref(effort, number)
        listing = git_out(root, "for-each-ref", "--format=%(refname:short)\t%(objectname)",
                          "refs/heads/%s/" % effort) or ""
        archived_branches = []
        for row in listing.splitlines():
            if "\t" not in row:
                continue
            b_name, b_oid = row.split("\t", 1)
            b_oid = b_oid.strip()
            bm = TASK_BRANCH_RE.match(b_name)
            if not bm or bm.group(1) != effort or norm_number(bm.group(2)) != number:
                continue
            done_listing = git_out(root, "ls-tree", "-r", "--name-only", b_oid, "--",
                                   ".workflow/done/%s" % effort) or ""
            done_rel = None
            for rel in done_listing.splitlines():
                fm = TASK_FILE_RE.match(os.path.basename(rel))
                if fm and norm_number(fm.group(1)) == number:
                    done_rel = rel
                    break
            if not done_rel:
                continue
            tasks_listing = git_out(root, "ls-tree", "-r", "--name-only", b_oid, "--",
                                    ".workflow/tasks") or ""
            still_open = False
            for rel in tasks_listing.splitlines():
                parts = rel.split("/")
                fm = TASK_FILE_RE.match(parts[-1])
                if not fm or norm_number(fm.group(1)) != number:
                    continue
                if len(parts) >= 4 and parts[2] == effort:
                    still_open = True
                    break
                if len(parts) == 3:
                    blob_text = git_out(root, "show", "%s:%s" % (b_oid, rel)) or ""
                    if read_fields(rel, lines=split_text(blob_text)).get("effort") == effort:
                        still_open = True
                        break
            if not still_open:
                archived_branches.append((b_name, b_oid, done_rel))
        if not archived_branches:
            sys.stderr.write("Error: task %s is not archived yet; run 'workflow task archive %s' and commit first\n"
                             % (ref, ref))
            return 1
        if len(archived_branches) > 1:
            sys.stderr.write("Error: multiple local branches have archived %s: %s\n"
                             % (ref, ", ".join(b for b, _, _ in archived_branches)))
            return 1
        source_branch, source_oid, done_rel = archived_branches[0]
        source_wt = wt_by_branch.get(source_branch)
        if source_wt:
            wt_dirty = git_out(source_wt, "status", "--porcelain", "--untracked-files=normal")
            if wt_dirty is None:
                sys.stderr.write("Error: failed to inspect git status in %s\n" % source_wt)
                return 1
            if wt_dirty.strip():
                sys.stderr.write("Error: task worktree %s has uncommitted changes; commit or stash them before landing\n"
                                 % source_wt)
                return 1
        blob_text = git_out(root, "show", "%s:%s" % (source_oid, done_rel)) or ""
        meta = read_fields(done_rel, lines=split_text(blob_text))
        title = meta.title or meta.get("task") or "Untitled"
        spec_rel = ".workflow/specs/%s.md" % effort
        spec_blob = git_out(root, "show", "%s:%s" % (source_oid, spec_rel))
        if spec_blob is not None:
            spec_meta = read_fields(spec_rel, lines=split_text(spec_blob))
        else:
            spec_path = os.path.join(wf, "specs", effort + ".md")
            if os.path.isfile(spec_path):
                spec_meta = read_fields(spec_path)

    integration = spec_meta.get("integration branch").strip() if spec_meta else ""
    if integration and not (integration.startswith("<") and integration.endswith(">")):
        target = integration
    else:
        target = main_branch(root)
    if not target:
        sys.stderr.write("Error: cannot determine target branch (no main or master branch)\n")
        return 1
    if not (git_out(root, "rev-parse", "--verify", "--quiet", "--end-of-options",
                    "refs/heads/" + target + "^{commit}") or "").strip():
        sys.stderr.write("Error: target branch '%s' does not exist locally\n" % target)
        return 1
    if source_branch == target:
        sys.stderr.write("Error: already on target branch %s\n" % target)
        return 1

    common_dir = (git_out(root, "rev-parse", "--git-common-dir") or "").strip()
    if not common_dir:
        sys.stderr.write("Error: cannot determine git common directory\n")
        return 1
    if not os.path.isabs(common_dir):
        common_dir = os.path.normpath(os.path.join(root, common_dir))
    lock_path = os.path.join(common_dir, "workflow-land.lock")

    with open(lock_path, "a+") as lock_fh:
        if fcntl is not None:
            fcntl.flock(lock_fh.fileno(), fcntl.LOCK_EX)
        try:
            target_oid = (git_out(root, "rev-parse", "--verify", "--quiet", "--end-of-options",
                                  "refs/heads/" + target + "^{commit}") or "").strip()
            if not target_oid:
                sys.stderr.write("Error: target branch '%s' does not exist locally\n" % target)
                return 1
            wt_by_branch = {
                entry["branch"][len("refs/heads/"):]: entry["path"]
                for entry in worktree_entries(root)
                if (entry.get("branch") or "").startswith("refs/heads/")
            }
            if is_ancestor_commit(root, source_oid, target_oid, {}):
                jout(True, extra={"target": target, "merge": target_oid, "already": True}, ref=ref)
                if fmt != "json":
                    sys.stdout.write("Task %s is already landed on %s (%s)\n" % (ref, target, target_oid[:10]))
            else:
                if not is_ancestor_commit(root, target_oid, source_oid, {}):
                    sys.stderr.write("Error: target branch '%s' has commits not in '%s'; "
                                     "merge or rebase '%s' into the task branch and rerun Check before landing\n"
                                     % (target, source_branch or source_oid[:10], target))
                    return 1
                target_wt = wt_by_branch.get(target)
                merge_msg = "merge(%s): land task %02d %s" % (effort, int(number), title)
                if target_wt:
                    t_dirty = git_out(target_wt, "status", "--porcelain", "--untracked-files=normal")
                    if t_dirty is None:
                        sys.stderr.write("Error: failed to inspect git status in %s\n" % target_wt)
                        return 1
                    if t_dirty.strip():
                        sys.stderr.write("Error: target worktree %s has uncommitted changes; "
                                         "commit or stash them before landing\n" % target_wt)
                        return 1
                    proc = subprocess.run(
                        ["git", "-C", target_wt, "merge", "--no-ff", source_branch or source_oid, "-m", merge_msg],
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True
                    )
                    if proc.returncode != 0:
                        detail = (proc.stderr or proc.stdout or "").strip()
                        # Never leave a half-merged MERGE_HEAD behind: abort so
                        # the target worktree is clean again, and say how to
                        # move forward.
                        subprocess.run(["git", "-C", target_wt, "merge", "--abort"],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                        msg = ("failed to merge into %s%s; the merge was aborted and %s is clean. "
                               "Merge %s into the task branch %s, rerun Check, and retry."
                               % (target, (": " + detail) if detail else "", target_wt,
                                  target, source_branch or source_oid[:10]))
                        sys.stderr.write("Error: %s\n" % msg)
                        jout(False, error=msg, ref=ref)
                        return 1
                    merge_oid = (git_out(target_wt, "rev-parse", "HEAD") or "").strip()
                else:
                    proc_ct = subprocess.run(
                        ["git", "-C", root, "commit-tree", source_oid + "^{tree}",
                         "-p", target_oid, "-p", source_oid, "-m", merge_msg],
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True
                    )
                    if proc_ct.returncode != 0:
                        detail = (proc_ct.stderr or proc_ct.stdout or "").strip()
                        sys.stderr.write("Error: failed to create merge commit for %s%s\n"
                                         % (target, (": " + detail) if detail else ""))
                        return 1
                    merge_oid = proc_ct.stdout.strip()
                    proc_ur = subprocess.run(
                        ["git", "-C", root, "update-ref", "-m", "workflow task land %s" % ref,
                         "refs/heads/" + target, merge_oid, target_oid],
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True
                    )
                    if proc_ur.returncode != 0:
                        detail = (proc_ur.stderr or proc_ur.stdout or "").strip()
                        sys.stderr.write("Error: failed to update %s%s\n"
                                         % (target, (": " + detail) if detail else ""))
                        return 1
                jout(True, extra={"target": target, "merge": merge_oid}, ref=ref)
                if fmt != "json":
                    sys.stdout.write("Landed task %s onto %s (%s)\n" % (ref, target, merge_oid[:10]))

            if cleanup:
                if source_wt:
                    cwd_real = os.path.realpath(os.getcwd())
                    swt_real = os.path.realpath(source_wt)
                    if cwd_real == swt_real or cwd_real.startswith(swt_real + os.sep):
                        sys.stderr.write("Note: kept active worktree %s (current directory is inside it); "
                                         "remove from another tree with: git worktree remove %s\n"
                                         % (source_wt, source_wt))
                    else:
                        proc_rm = subprocess.run(
                            ["git", "-C", root, "worktree", "remove", source_wt],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True
                        )
                        if proc_rm.returncode != 0:
                            detail = (proc_rm.stderr or proc_rm.stdout or "").strip()
                            sys.stderr.write("Warning: could not remove worktree %s%s\n"
                                             % (source_wt, (": " + detail) if detail else ""))
                        elif source_branch:
                            proc_bd = subprocess.run(
                                ["git", "-C", root, "branch", "-d", source_branch],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True
                            )
                            if proc_bd.returncode != 0:
                                detail = (proc_bd.stderr or proc_bd.stdout or "").strip()
                                sys.stderr.write("Warning: could not delete branch %s%s\n"
                                                 % (source_branch, (": " + detail) if detail else ""))
                elif source_branch and source_branch != current:
                    proc_bd = subprocess.run(
                        ["git", "-C", root, "branch", "-d", source_branch],
                        stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True
                    )
                    if proc_bd.returncode != 0:
                        detail = (proc_bd.stderr or proc_bd.stdout or "").strip()
                        sys.stderr.write("Warning: could not delete branch %s%s\n"
                                         % (source_branch, (": " + detail) if detail else ""))
        finally:
            if fcntl is not None:
                fcntl.flock(lock_fh.fileno(), fcntl.LOCK_UN)
    return 0


def cmd_task(args):
    if not args or args[0] in ("-h", "--help"):
        (sys.stdout if args else sys.stderr).write(TASK_USAGE)
        return 0 if args else 2

    subcommand = args[0]
    sub_args = [a for a in args[1:] if a != "--no-color"]
    if len(sub_args) != len(args) - 1:
        os.environ["NO_COLOR"] = "1"

    if subcommand in ("-h", "--help"):
        sys.stdout.write(TASK_USAGE)
        return 0

    if subcommand == "start":
        if not sub_args:
            sys.stderr.write("Error: missing task argument\n")
            sys.stderr.write(TASK_START_USAGE)
            return 2
        if sub_args[0] in ("-h", "--help"):
            sys.stdout.write(TASK_START_USAGE)
            return 0
        if len(sub_args) > 1:
            sys.stderr.write("Error: unexpected extra argument: %s\n" % sub_args[1])
            return 2
        return task_start(sub_args[0])

    if subcommand == "archive":
        if not sub_args:
            sys.stderr.write("Error: missing task argument\n")
            sys.stderr.write(TASK_ARCHIVE_USAGE)
            return 2
        if sub_args[0] in ("-h", "--help"):
            sys.stdout.write(TASK_ARCHIVE_USAGE)
            return 0
        fmt = "text"
        task_arg = None
        i = 0
        while i < len(sub_args):
            arg = sub_args[i]
            if arg == "--format":
                if i + 1 >= len(sub_args):
                    return usage_error("--format requires text or json", "")
                fmt = sub_args[i + 1]
                i += 1
            elif arg.startswith("--format="):
                fmt = arg[len("--format="):]
            elif arg.startswith("-") and task_arg is None:
                return usage_error("unknown option: %s" % arg, TASK_ARCHIVE_USAGE)
            elif task_arg is None:
                task_arg = arg
            else:
                return usage_error("unexpected extra argument: %s" % arg, TASK_ARCHIVE_USAGE)
            i += 1
        if fmt not in ("text", "json"):
            return usage_error("invalid format: %s (use text or json)" % fmt, "")
        if not task_arg:
            sys.stderr.write("Error: missing task argument\n")
            sys.stderr.write(TASK_ARCHIVE_USAGE)
            return 2
        return task_archive(task_arg, fmt=fmt)

    if subcommand == "show":
        if not sub_args:
            sys.stderr.write("Error: missing task argument\n")
            sys.stderr.write(TASK_SHOW_USAGE)
            return 2
        if sub_args[0] in ("-h", "--help"):
            sys.stdout.write(TASK_SHOW_USAGE)
            return 0
        fmt = "text"
        task_arg = None
        i = 0
        while i < len(sub_args):
            arg = sub_args[i]
            if arg == "--format":
                if i + 1 >= len(sub_args):
                    return usage_error("--format requires text or json", "")
                fmt = sub_args[i + 1]
                i += 1
            elif arg.startswith("--format="):
                fmt = arg[len("--format="):]
            elif arg.startswith("-") and task_arg is None:
                return usage_error("unknown option: %s" % arg, TASK_SHOW_USAGE)
            elif task_arg is None:
                task_arg = arg
            else:
                return usage_error("unexpected extra argument: %s" % arg, TASK_SHOW_USAGE)
            i += 1
        if fmt not in ("text", "json"):
            return usage_error("invalid format: %s (use text or json)" % fmt, "")
        if not task_arg:
            sys.stderr.write("Error: missing task argument\n")
            sys.stderr.write(TASK_SHOW_USAGE)
            return 2
        return task_show(task_arg, fmt=fmt)

    if subcommand == "land":
        if not sub_args:
            sys.stderr.write("Error: missing task argument\n")
            sys.stderr.write(TASK_LAND_USAGE)
            return 2
        cleanup = False
        fmt = "text"
        task_arg = None
        i = 0
        while i < len(sub_args):
            arg = sub_args[i]
            if arg in ("-h", "--help"):
                sys.stdout.write(TASK_LAND_USAGE)
                return 0
            if arg == "--cleanup":
                cleanup = True
            elif arg == "--format":
                if i + 1 >= len(sub_args):
                    return usage_error("--format requires text or json", "")
                fmt = sub_args[i + 1]
                i += 1
            elif arg.startswith("--format="):
                fmt = arg[len("--format="):]
            elif arg.startswith("-") and task_arg is None:
                return usage_error("unknown option: %s" % arg, TASK_LAND_USAGE)
            elif task_arg is None:
                task_arg = arg
            else:
                return usage_error("unexpected extra argument: %s" % arg, TASK_LAND_USAGE)
            i += 1
        if fmt not in ("text", "json"):
            return usage_error("invalid format: %s (use text or json)" % fmt, "")
        if not task_arg:
            sys.stderr.write("Error: missing task argument\n")
            sys.stderr.write(TASK_LAND_USAGE)
            return 2
        return task_land(task_arg, cleanup=cleanup, fmt=fmt)

    sys.stderr.write("Error: unknown task subcommand: %s\n" % subcommand)
    sys.stderr.write(TASK_USAGE)
    return 2

# ------------------------------------------------------------------- main

MAIN_USAGE = """workflow-core.py %s - validate, queue and task lifecycle for the workflow toolkit

Usage: workflow-core.py validate [--strict] [--audit] [--staged] [--format text|json] [--no-color]
       workflow-core.py next [--effort SLUG] [--all] [--brief] [--format text|json] [--no-color]
       workflow-core.py task start <task>
       workflow-core.py task show <task> [--format text|json]
       workflow-core.py task archive <task> [--format text|json]
       workflow-core.py task land <task> [--cleanup] [--format text|json]
       workflow-core.py <command> --help
""" % VERSION


def main(argv):
    if not argv or argv[0] in ("-h", "--help"):
        (sys.stdout if argv else sys.stderr).write(MAIN_USAGE)
        return 0 if argv else 2
    command, args = argv[0], argv[1:]
    if command == "validate":
        return cmd_validate(args)
    if command == "next":
        return cmd_next(args)
    if command == "task":
        return cmd_task(args)
    if command == "seed-ledger":
        # Internal: `workflow update --local-docs` runs this when a project
        # switches to local mode, to grandfather the archives already present.
        root = project_root()
        wf = os.path.join(root, ".workflow")
        if os.path.isdir(wf):
            try:
                seed_ledger_if_empty(wf, root)
            except OSError as e:
                sys.stderr.write("Error: could not write .workflow/done/.ledger: %s\n" % e)
                return 1
        return 0
    if command == "pulse":
        sys.stderr.write("workflow pulse was removed: run 'workflow next --brief'\n")
        return 2
    sys.stderr.write("Error: unknown command: %s\n" % command)
    sys.stderr.write(MAIN_USAGE)
    return 2

if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    except BrokenPipeError:
        sys.exit(0)
    except KeyboardInterrupt:
        sys.exit(130)
