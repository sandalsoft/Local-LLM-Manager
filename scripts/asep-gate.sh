#!/usr/bin/env bash
set -euo pipefail

ACTION="${1:-}"
shift || true

PROJECT="."
REASON=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --project)
      PROJECT="$2"
      shift 2
      ;;
    --reason)
      REASON="$2"
      shift 2
      ;;
    *)
      echo "Unknown flag: $1" >&2
      exit 2
      ;;
  esac
done

cd "$PROJECT"
mkdir -p .asep

install_precommit() {
  if [[ -d .git ]]; then
    if mkdir -p .git/hooks 2>/dev/null && (cat > .git/hooks/pre-commit <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
bash scripts/asep-gate.sh verify --project .
EOF
    ) 2>/dev/null; then
      chmod +x .git/hooks/pre-commit 2>/dev/null || true
    else
      echo "Note: .git/hooks write-protected by environment; lock enforced via .asep/lock.json + chmod a-w."
    fi
  fi
}

case "$ACTION" in
  lock-contracts)
    python3 - <<'PY'
import hashlib, json, os, pathlib, datetime

lock_path = pathlib.Path(".asep/lock.json")
data = json.loads(lock_path.read_text()) if lock_path.exists() else {"version": "1.1.0", "contracts": {}, "verification": {}, "history": []}

contracts = {}
root = pathlib.Path("contracts")
if not root.exists():
    raise SystemExit("ERROR: contracts/ directory does not exist")

for p in sorted(root.rglob("*")):
    if p.is_file():
        rel = p.as_posix()
        contracts[rel] = hashlib.sha256(p.read_bytes()).hexdigest()

if not contracts:
    raise SystemExit("ERROR: contracts/ contains zero files")

data["contracts"] = contracts
data["contracts_locked_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
lock_path.write_text(json.dumps(data, indent=2) + "\n")
print(f"Locked {len(contracts)} contract files in .asep/lock.json")
PY
    chmod -R a-w contracts
    install_precommit
    ;;

  lock-verification)
    python3 - <<'PY'
import hashlib, json, pathlib, datetime

lock_path = pathlib.Path(".asep/lock.json")
data = json.loads(lock_path.read_text()) if lock_path.exists() else {"version": "1.1.0", "contracts": {}, "verification": {}, "history": []}

verification = {}
for folder in ("tests", "evals"):
    root = pathlib.Path(folder)
    if not root.exists():
        continue
    for p in sorted(root.rglob("*")):
        if p.is_file():
            rel = p.as_posix()
            if rel.startswith("evals/candidates/"):
                continue
            verification[rel] = hashlib.sha256(p.read_bytes()).hexdigest()

if not verification:
    raise SystemExit("ERROR: tests/ and evals/ contain zero lockable files")

data["verification"] = verification
data["verification_locked_at"] = datetime.datetime.now(datetime.timezone.utc).isoformat()
lock_path.write_text(json.dumps(data, indent=2) + "\n")
print(f"Locked {len(verification)} verification files in .asep/lock.json")
PY
    [[ -d tests ]] && chmod -R a-w tests
    if [[ -d evals ]]; then
      mkdir -p evals/candidates
      find evals -path "evals/candidates" -prune -o -exec chmod a-w {} +
      chmod u+w evals/candidates
    fi
    install_precommit
    ;;

  verify)
    python3 - <<'PY'
import hashlib, json, pathlib, sys

lock_path = pathlib.Path(".asep/lock.json")
if not lock_path.exists():
    sys.exit("ASEP VERIFY FAILED: .asep/lock.json missing")

data = json.loads(lock_path.read_text())
errors = []

def check_tree(expected_map, roots, skip_prefix=None):
    seen = set()
    for folder in roots:
        root = pathlib.Path(folder)
        if not root.exists():
            continue
        for p in sorted(root.rglob("*")):
            if p.is_file():
                rel = p.as_posix()
                if skip_prefix and rel.startswith(skip_prefix):
                    continue
                seen.add(rel)
                digest = hashlib.sha256(p.read_bytes()).hexdigest()
                if rel not in expected_map:
                    errors.append(f"INJECTED unlocked file: {rel}")
                elif expected_map[rel] != digest:
                    errors.append(f"MODIFIED locked file: {rel}")
    for rel in expected_map:
        if rel not in seen:
            errors.append(f"DELETED locked file: {rel}")

if data.get("contracts"):
    check_tree(data["contracts"], ["contracts"])
if data.get("verification"):
    check_tree(data["verification"], ["tests", "evals"], skip_prefix="evals/candidates/")

if errors:
    for e in errors:
        print(f"TAMPER DETECTED: {e}", file=sys.stderr)
    sys.exit(1)

print(f"ASEP VERIFY OK: {len(data.get('contracts', {}))} contracts + {len(data.get('verification', {}))} verification files intact.")
PY
    ;;

  unlock)
    if [[ -z "$REASON" ]]; then
      echo "ERROR: --reason <TICKET_ID> is required to unlock" >&2
      exit 2
    fi
    [[ -d contracts ]] && chmod -R u+w contracts
    [[ -d tests ]] && chmod -R u+w tests
    [[ -d evals ]] && chmod -R u+w evals
    python3 - "$REASON" <<'PY'
import json, pathlib, sys, datetime
reason = sys.argv[1]
lock_path = pathlib.Path(".asep/lock.json")
if lock_path.exists():
    data = json.loads(lock_path.read_text())
    data.setdefault("history", []).append({
        "action": "unlock",
        "reason": reason,
        "timestamp": datetime.datetime.now(datetime.timezone.utc).isoformat()
    })
    lock_path.write_text(json.dumps(data, indent=2) + "\n")
print(f"Unlocked contracts/tests/evals with recorded ticket reason: {reason}")
PY
    ;;

  *)
    echo "Usage: asep-gate.sh <lock-contracts|lock-verification|verify|unlock> [--project <dir>] [--reason <id>]" >&2
    exit 2
    ;;
esac
