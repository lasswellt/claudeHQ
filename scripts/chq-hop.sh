#!/usr/bin/env bash
# Move one Claude Code session from this machine to another claudeHQ machine (default: devbox)
# and reopen it there inside the `chq` tmux server, where the claudeHQ agent attaches to it.
# Run manually on the source machine. Needs: ssh access to the target, rsync, git, python3.
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: scripts/chq-hop.sh <session-id> [options]

Moves a Claude Code session to another machine with the same paths and resumes it there
in `tmux -L chq`. The session must not be running here: /exit it first.

Steps:
  1. find the session's transcript and cwd; refuse if its process is still alive
  2. git: refuse unless the local branch is pushed and there is only one worktree;
     on the target clone if missing, fetch, check out the same branch, fast-forward
  3. carry uncommitted changes (git diff), untracked files, and ignored files
     (minus dependency/build/cache directories)
  4. copy the transcript, its session folder, file-history, and the project's memory folder
  5. start `claude --resume <id>` in tmux -L chq on the target and check it stays up
  6. rename the local transcript to <id>.jsonl.moved

Options:
  --host <ssh-host>       target machine (default: devbox)
  --ask-permissions       resume without --dangerously-skip-permissions (approvals go to claudeHQ)
  --allow-worktrees       do not refuse when the repo has extra worktrees (they are NOT moved)
  --no-launch             copy everything but do not start the session on the target
  --transcript-only       skip steps 2-3: the repo is already on the target (e.g. another
                          moved session is running in it); requires the same commit there
  --dry-run               print what would happen, change nothing
  -h, --help              this text
USAGE
}

HOST=devbox
SKIP_PERMS=1
ALLOW_WT=0
LAUNCH=1
TONLY=0
DRY=0
ID=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --ask-permissions) SKIP_PERMS=0; shift ;;
    --allow-worktrees) ALLOW_WT=1; shift ;;
    --no-launch) LAUNCH=0; shift ;;
    --transcript-only) TONLY=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
    *) ID="$1"; shift ;;
  esac
done
[[ "$ID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || { echo "need a full session id (uuid)" >&2; exit 2; }

say() { printf '\033[1m[hop]\033[0m %s\n' "$*"; }
die() { printf '\033[31m[hop] %s\033[0m\n' "$*" >&2; exit 1; }
run() { if [[ $DRY -eq 1 ]]; then printf '  (dry-run) %s\n' "$*"; else "$@"; fi; }
remote() { ssh -o BatchMode=yes "$HOST" bash -lc "$(printf '%q' "$1")"; }

CLAUDE_DIR="$HOME/.claude"

# ── 1. locate the session ───────────────────────────────────────────
mapfile -t found < <(ls "$CLAUDE_DIR"/projects/*/"$ID.jsonl" 2>/dev/null || true)
[[ ${#found[@]} -eq 1 ]] || die "expected one transcript for $ID, found ${#found[@]}"
JSONL="${found[0]}"
PROJ_DIR="$(dirname "$JSONL")"

# A live process for this session? (~/.claude/sessions/<pid>.json records pid + sessionId)
LIVE_PID="$(python3 - "$CLAUDE_DIR/sessions" "$ID" <<'PY'
import json, os, sys
d, sid = sys.argv[1], sys.argv[2]
for f in os.listdir(d) if os.path.isdir(d) else []:
    if not f.endswith('.json'):
        continue
    try:
        s = json.load(open(os.path.join(d, f)))
    except Exception:
        continue
    if s.get('sessionId') == sid and os.path.exists(f"/proc/{s.get('pid')}"):
        print(s['pid'])
PY
)"
[[ -z "$LIVE_PID" ]] || die "session is still running here (pid $LIVE_PID). Type /exit in it, then rerun."
AGE=$(( $(date +%s) - $(stat -c %Y "$JSONL") ))
[[ $AGE -ge 30 ]] || die "transcript was written ${AGE}s ago; something may still have it open. Wait and rerun."

CWD="$(python3 - "$JSONL" <<'PY'
import json, sys
cwd = None
for line in open(sys.argv[1]):
    try:
        d = json.loads(line)
    except Exception:
        continue
    if d.get('cwd'):
        cwd = d['cwd']   # last recorded cwd wins
print(cwd or '')
PY
)"
[[ -n "$CWD" && -d "$CWD" ]] || die "could not determine the session's working directory (got '$CWD')"
say "session $ID"
say "cwd     $CWD"
say "target  $HOST"

# ── 2. git parity ───────────────────────────────────────────────────
IS_GIT=0
if [[ $TONLY -eq 1 ]]; then
  # The target checkout is in use; touch nothing in it, only confirm it is the same commit.
  LOCAL_SHA="$(git -C "$CWD" rev-parse HEAD 2>/dev/null || true)"
  REMOTE_SHA="$(remote "git -C $(printf '%q' "$CWD") rev-parse HEAD 2>/dev/null || true")"
  [[ -n "$REMOTE_SHA" ]] || die "$CWD is not a git checkout on $HOST; run without --transcript-only"
  [[ "$LOCAL_SHA" == "$REMOTE_SHA" ]] || die "$CWD is at ${REMOTE_SHA:0:9} on $HOST but ${LOCAL_SHA:0:9} here"
  git -C "$CWD" diff --quiet HEAD || die "$CWD has uncommitted changes here; they would not move"
  say "git     same commit on $HOST (${LOCAL_SHA:0:9}); repo left untouched"
elif git -C "$CWD" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  IS_GIT=1
  TOP="$(git -C "$CWD" rev-parse --show-toplevel)"
  BRANCH="$(git -C "$TOP" rev-parse --abbrev-ref HEAD)"
  [[ "$BRANCH" != HEAD ]] || die "$TOP is on a detached HEAD"
  ORIGIN="$(git -C "$TOP" remote get-url origin)" || die "$TOP has no origin remote"
  git -C "$TOP" fetch -q origin "$BRANCH" || die "cannot fetch $BRANCH from origin"
  AHEAD="$(git -C "$TOP" rev-list --count "origin/$BRANCH..HEAD")"
  [[ "$AHEAD" -eq 0 ]] || die "$BRANCH has $AHEAD unpushed commit(s); push first"
  WT="$(git -C "$TOP" worktree list | wc -l)"
  if [[ "$WT" -gt 1 && $ALLOW_WT -eq 0 ]]; then
    die "$TOP has $((WT - 1)) extra worktree(s); finish or remove them, or pass --allow-worktrees (they will not move)"
  fi
  STASHES="$(git -C "$TOP" stash list | wc -l)"
  [[ "$STASHES" -eq 0 ]] || say "warning: $STASHES stash(es) stay behind on this machine"
  HEAD_SHA="$(git -C "$TOP" rev-parse HEAD)"
  say "git     $BRANCH @ ${HEAD_SHA:0:9} (pushed)"

  REMOTE_GIT=$(cat <<EOF
set -e
if [ ! -d $(printf '%q' "$TOP")/.git ]; then
  mkdir -p $(printf '%q' "$(dirname "$TOP")")
  git clone -q $(printf '%q' "$ORIGIN") $(printf '%q' "$TOP")
fi
cd $(printf '%q' "$TOP")
if [ -n "\$(git status --porcelain --untracked-files=no)" ]; then echo "target checkout has uncommitted changes" >&2; exit 3; fi
git fetch -q origin
git checkout -q $(printf '%q' "$BRANCH") 2>/dev/null || git checkout -q -b $(printf '%q' "$BRANCH") --track origin/$(printf '%q' "$BRANCH")
git merge -q --ff-only $(printf '%q' "$HEAD_SHA")
test "\$(git rev-parse HEAD)" = $(printf '%q' "$HEAD_SHA")
EOF
)
  if [[ $DRY -eq 1 ]]; then say "(dry-run) would clone/fetch/check out $BRANCH on $HOST"; else
    remote "$REMOTE_GIT" || die "could not bring $TOP to $BRANCH @ ${HEAD_SHA:0:9} on $HOST"
  fi

  # ── 3. working-tree state ─────────────────────────────────────────
  if ! git -C "$TOP" diff --quiet HEAD; then
    say "carrying uncommitted changes ($(git -C "$TOP" diff --name-only HEAD | wc -l) file(s))"
    if [[ $DRY -eq 0 ]]; then
      git -C "$TOP" diff --binary HEAD | ssh -o BatchMode=yes "$HOST" "cd $(printf '%q' "$TOP") && git apply --whitespace=nowarn" \
        || die "could not apply the diff on $HOST"
    fi
  fi
  # Untracked + ignored files, without dependencies, build output and caches.
  EXCL='(^|/)(node_modules|\.venv|venv|__pycache__|\.mypy_cache|\.pytest_cache|\.ruff_cache|\.cache|\.turbo|\.nuxt|\.output|\.next|dist|build|lib|bundled|coverage|\.firebase|\.husky/_)(/|$)|\.tsbuildinfo$|\.log$|(^|/)\.eslintcache'
  LIST="$(mktemp)"
  trap 'rm -f "$LIST"' EXIT
  {
    git -C "$TOP" ls-files --others --exclude-standard
    git -C "$TOP" ls-files --others --ignored --exclude-standard --directory
  } | grep -Ev "$EXCL" | sort -u > "$LIST" || true
  if [[ -s "$LIST" ]]; then
    say "carrying $(wc -l < "$LIST") untracked/ignored path(s):"
    sed 's/^/    /' "$LIST" | head -40
    run rsync -a --files-from="$LIST" -r "$TOP/" "$HOST:$TOP/"
  fi
else
  say "warning: $CWD is not a git repo; copying the directory as is"
  run ssh -o BatchMode=yes "$HOST" "mkdir -p $(printf '%q' "$CWD")"
  run rsync -a --exclude node_modules --exclude .venv "$CWD/" "$HOST:$CWD/"
fi

# ── 4. transcript files ─────────────────────────────────────────────
say "copying transcript ($(du -h "$JSONL" | cut -f1))"
run ssh -o BatchMode=yes "$HOST" "mkdir -p $(printf '%q' "$PROJ_DIR") ~/.claude/file-history"
run rsync -a "$JSONL" "$HOST:$PROJ_DIR/"
[[ -d "$PROJ_DIR/$ID" ]] && run rsync -a "$PROJ_DIR/$ID" "$HOST:$PROJ_DIR/"
[[ -d "$CLAUDE_DIR/file-history/$ID" ]] && run rsync -a "$CLAUDE_DIR/file-history/$ID" "$HOST:.claude/file-history/"
# The project's memory folder is shared by its sessions; add what the target lacks, overwrite nothing.
[[ -d "$PROJ_DIR/memory" ]] && run rsync -a --ignore-existing "$PROJ_DIR/memory/" "$HOST:$PROJ_DIR/memory/"

# ── 5. launch under claudeHQ ────────────────────────────────────────
NAME="chq-${ID:0:8}"
if [[ $LAUNCH -eq 1 ]]; then
  PERM=""
  [[ $SKIP_PERMS -eq 1 ]] && PERM=" --dangerously-skip-permissions"
  REMOTE_LAUNCH=$(cat <<EOF
set -e
[ -n "\${CHQ_HOOK_TOKEN:-}" ] || { [ -f ~/.config/chq/hook.env ] && . ~/.config/chq/hook.env; }
[ -n "\${CHQ_HOOK_TOKEN:-}" ] || { echo "CHQ_HOOK_TOKEN not set on target; hooks would fail" >&2; exit 4; }
export CHQ_MACHINE_ID="\${CHQ_MACHINE_ID:-\$(hostname)}"
# Same folder was trusted on the source machine; skip the trust prompt that would block the resume.
python3 - $(printf '%q' "$CWD") <<'PY'
import json, os, sys
p = os.path.expanduser('~/.claude.json')
c = json.load(open(p)) if os.path.exists(p) else {}
c.setdefault('projects', {}).setdefault(sys.argv[1], {})['hasTrustDialogAccepted'] = True
tmp = p + '.chq-hop'
json.dump(c, open(tmp, 'w'), indent=2)
os.replace(tmp, p)
PY
CONF=~/.local/share/claudehq/deploy/tmux/chq.conf
if tmux -L chq has-session -t =$NAME 2>/dev/null; then echo "tmux session $NAME already exists on target" >&2; exit 5; fi
if [ -f "\$CONF" ]; then F="-f \$CONF"; else F=""; fi
tmux -L chq \$F new-session -d -s $NAME -c $(printf '%q' "$CWD") -- claude --resume $ID$PERM
[ -f "\$CONF" ] && tmux -L chq source-file "\$CONF" 2>/dev/null || true
sleep 6
tmux -L chq has-session -t =$NAME 2>/dev/null || { echo "claude exited right after resuming" >&2; exit 6; }
tmux -L chq capture-pane -p -t $NAME: | grep -v '^\s*\$' | tail -8
EOF
)
  if [[ $DRY -eq 1 ]]; then say "(dry-run) would start tmux -L chq session $NAME: claude --resume $ID$PERM"; else
    remote "$REMOTE_LAUNCH" || die "launch on $HOST failed; transcript is copied, local copy left in place"
    say "running on $HOST in tmux -L chq session $NAME"
  fi
fi

# ── 6. retire the local copy ────────────────────────────────────────
run mv "$JSONL" "$JSONL.moved"
say "done. Attach from the claudeHQ dashboard, or: ssh -t $HOST tmux -L chq attach -t $NAME"
