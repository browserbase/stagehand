#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
PROOFS_DIR="${REPO_ROOT}/proofs"

if [ -d "${HOME}/.elan/bin" ]; then
  export PATH="${HOME}/.elan/bin:${PATH}"
fi

if ! command -v lake >/dev/null 2>&1; then
  echo "ERROR: 'lake' not found in PATH. Install Lean 4 via elan first." >&2
  exit 1
fi

echo "==> Scanning Lean proof sources for forbidden constructs (sorry, admit, axiom) outside comments..."
LEAN_FILES=()
while IFS= read -r -d '' file; do
  LEAN_FILES+=("${file}")
done < <(find "${PROOFS_DIR}" -path "${PROOFS_DIR}/.lake" -prune -o -name '*.lean' -print0)

if [ "${#LEAN_FILES[@]}" -eq 0 ]; then
  echo "ERROR: No .lean files found under ${PROOFS_DIR}" >&2
  exit 1
fi

python3 - "${LEAN_FILES[@]}" <<'PY'
import re
import sys
from pathlib import Path

def strip_lean_comments_and_strings(text: str) -> str:
    out: list[str] = []
    i = 0
    n = len(text)
    block_depth = 0
    in_line_comment = False
    in_string = False
    while i < n:
        ch = text[i]
        nxt = text[i + 1] if i + 1 < n else ""
        if in_line_comment:
            if ch == "\n":
                in_line_comment = False
                out.append("\n")
            i += 1
            continue
        if block_depth > 0:
            if ch == "/" and nxt == "-":
                block_depth += 1
                i += 2
            elif ch == "-" and nxt == "/":
                block_depth -= 1
                i += 2
            else:
                if ch == "\n":
                    out.append("\n")
                i += 1
            continue
        if in_string:
            if ch == "\\" and i + 1 < n:
                i += 2
            elif ch == '"':
                in_string = False
                i += 1
            else:
                if ch == "\n":
                    out.append("\n")
                i += 1
            continue
        if ch == "-" and nxt == "-":
            in_line_comment = True
            i += 2
            continue
        if ch == "/" and nxt == "-":
            block_depth = 1
            i += 2
            continue
        if ch == '"':
            in_string = True
            i += 1
            continue
        out.append(ch)
        i += 1
    return "".join(out)

sorry_re = re.compile(r"\b(sorry|admit)\b")
axiom_re = re.compile(r"^[ \t]*(?:(?:private|protected)[ \t]+)?axiom[ \t]", re.MULTILINE)
failed = False

for raw_path in sys.argv[1:]:
    path = Path(raw_path)
    cleaned = strip_lean_comments_and_strings(path.read_text(encoding="utf-8"))
    for lineno, line in enumerate(cleaned.splitlines(), 1):
        if sorry_re.search(line):
            print(f"ERROR: Found forbidden 'sorry' or 'admit' at {path}:{lineno}: {line.strip()}", file=sys.stderr)
            failed = True
        if axiom_re.match(line):
            print(f"ERROR: Found custom 'axiom' declaration at {path}:{lineno}: {line.strip()}", file=sys.stderr)
            failed = True

sys.exit(1 if failed else 0)
PY

echo "==> Building Lean 4 proofs and oracle executable..."
cd "${PROOFS_DIR}"
BUILD_LOG="$(mktemp)"
trap 'rm -f "${BUILD_LOG}"' EXIT

lake build 2>&1 | tee "${BUILD_LOG}"

if grep -E '^warning:' "${BUILD_LOG}"; then
  echo "ERROR: Lean build emitted warnings." >&2
  exit 1
fi

echo "==> Running fresh axiom audit (StagehandProofs/AxiomAudit.lean)..."
AXIOM_OUTPUT="$(lake env lean StagehandProofs/AxiomAudit.lean 2>&1)"
printf '%s\n' "${AXIOM_OUTPUT}"

if printf '%s\n' "${AXIOM_OUTPUT}" | grep -Eq '\bsorryAx\b'; then
  echo "ERROR: Axiom audit detected 'sorryAx'!" >&2
  exit 1
fi

if ! printf '%s\n' "${AXIOM_OUTPUT}" | grep -Eq "depends on axioms:|does not depend on any axioms"; then
  echo "ERROR: Axiom audit produced no theorem axiom entries." >&2
  exit 1
fi

# Reject any axiom outside Lean's three standard logical axioms:
# propext, Classical.choice, Quot.sound. Handle multi-line axiom lists cleanly.
BAD_AXIOMS="$(
  printf '%s\n' "${AXIOM_OUTPUT}" \
    | tr '\n' ' ' \
    | grep -Eo 'depends on axioms: \[[^]]*\]' \
    | sed 's/depends on axioms: \[//; s/\]//' \
    | tr ',' '\n' \
    | tr -d ' \t\r' \
    | awk 'NF && $0 != "propext" && $0 != "Classical.choice" && $0 != "Quot.sound" { print }'
)"
if [ -n "${BAD_AXIOMS}" ]; then
  echo "ERROR: Unexpected non-standard axioms detected:" >&2
  printf '%s\n' "${BAD_AXIOMS}" >&2
  exit 1
fi

echo "==> Running stagehand-oracle reference checks..."
lake exe stagehand-oracle

echo "==> Validating stagehand-oracle --vectors JSON output..."
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: 'node' not found in PATH; required to validate stagehand-oracle --vectors JSON output." >&2
  exit 1
fi
VECTORS_JSON="$(lake exe stagehand-oracle --vectors)"
printf '%s' "${VECTORS_JSON}" | node -e '
  const fs = require("node:fs");
  const data = JSON.parse(fs.readFileSync(0, "utf8"));
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error("Expected non-empty JSON array of DomainPolicy vectors");
  }
  console.log(`Validated ${data.length} DomainPolicy JSON test vectors.`);
'

echo "==> All Lean 4 formal proofs, axiom audits, and oracle checks passed!"
