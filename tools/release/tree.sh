#!/bin/bash
# 由开发主线生成推到发布仓库的树：去掉全部开发文档。输出 tree id。
# 用法：tools/release/tree.sh [提交，默认 HEAD]
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
GIT_INDEX_FILE=$(mktemp -u)
export GIT_INDEX_FILE
trap 'rm -f "$GIT_INDEX_FILE"' EXIT
git read-tree "${1:-HEAD}"
git rm -rq --cached .workflow .agents AGENTS.md DESIGN.md
git write-tree
