#!/usr/bin/env bash
# Install the claudeHQ agent as a systemd USER service on a devbox.
#   install-agent.sh --hub-url ws://10.10.50.220:7700 --machine-id devbox --enroll [--project-root ~/Projects]
#     (the hub URL must resolve to a LAN address: Claude Code blocks HTTP hooks to Tailscale's 100.x range)
#   install-agent.sh --hub-url ws://10.10.50.220:7700 --machine-id devbox   (shared tokens, legacy)
#   install-agent.sh ... --shell-wrapper   (opt in: interactive `claude` starts inside the chq tmux server)
#   install-agent.sh --uninstall
# Tokens come from env CHQ_AGENT_TOKEN / CHQ_HOOK_TOKEN or an interactive prompt, never CLI args.
# With --enroll the one-time code (env CHQ_ENROLL_CODE or prompt, never a CLI arg) is exchanged at
# <hub>/api/enroll for this machine's own agent and hook tokens.
set -euo pipefail

DEST="$HOME/.local/share/claudehq"
CFG_DIR="$HOME/.config/chq"
ENV_FILE="$CFG_DIR/agent.env"
HOOK_ENV="$CFG_DIR/hook.env"
ENVD_FILE="$HOME/.config/environment.d/50-chq.conf"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT="$UNIT_DIR/chq-agent.service"
CHQ_DIR="$HOME/.chq"
BASHRC="$HOME/.bashrc"
BASHRC_MARK="# chq-hook-env (managed by install-agent.sh)"
# Second managed rc line (opt-in): sources the claude() tmux wrapper. Distinct from BASHRC_MARK so each is removable alone.
WRAP_MARK="# chq-claude-tmux (managed by install-agent.sh)"
ZSHRC="$HOME/.zshrc"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

die() { echo "error: $*" >&2; exit 1; }

usage() {
  cat >&2 <<EOF
usage: $0 --hub-url <ws[s]://host[:port]> --machine-id <id> [--enroll] [--project-root <dir>] [--shell-wrapper]
       $0 --uninstall
tokens: export CHQ_AGENT_TOKEN and CHQ_HOOK_TOKEN beforehand, or enter them at the prompt.
--enroll: get this machine's tokens from the hub with a one-time code (CHQ_ENROLL_CODE or prompt).
EOF
  exit 2
}

[ "$(id -u)" -ne 0 ] || die "refusing to run as root (Claude Code rejects bypass-permissions as root and the agent must use the user's ~/.claude)"

hub_url="" machine_id="" project_root="$HOME/Projects" uninstall=0 shell_wrapper=0 enroll=0
while [ $# -gt 0 ]; do
  case "$1" in
    --hub-url) [ $# -ge 2 ] || usage; hub_url="$2"; shift 2 ;;
    --machine-id) [ $# -ge 2 ] || usage; machine_id="$2"; shift 2 ;;
    --project-root) [ $# -ge 2 ] || usage; project_root="$2"; shift 2 ;;
    --shell-wrapper) shell_wrapper=1; shift ;;
    --enroll) enroll=1; shift ;;
    --uninstall) uninstall=1; shift ;;
    -h|--help) usage ;;
    *) usage ;;
  esac
done

if [ "$uninstall" -eq 1 ]; then
  prev_hub=""
  [ -f "$ENV_FILE" ] && prev_hub="$(sed -n 's/^CHQ_AGENT_HUB_URL=//p' "$ENV_FILE" | head -n1)"
  systemctl --user disable --now chq-agent 2>/dev/null || true
  rm -f "$UNIT" "$ENV_FILE" "$HOOK_ENV" "$ENVD_FILE"
  if [ -f "$HOME/.ssh/environment" ]; then
    tmp="$(mktemp)"
    grep -vE '^CHQ_(HOOK_TOKEN|MACHINE_ID)=' "$HOME/.ssh/environment" > "$tmp" || true
    cat "$tmp" > "$HOME/.ssh/environment"
    rm -f "$tmp"
  fi
  if [ -f "$BASHRC" ] && grep -qF "$BASHRC_MARK" "$BASHRC"; then
    tmp="$(mktemp)"
    grep -vF "$BASHRC_MARK" "$BASHRC" > "$tmp" || true
    cat "$tmp" > "$BASHRC"
    rm -f "$tmp"
  fi
  for rc in "$BASHRC" "$ZSHRC"; do
    if [ -f "$rc" ] && grep -qF "$WRAP_MARK" "$rc"; then
      tmp="$(mktemp)"
      grep -vF "$WRAP_MARK" "$rc" > "$tmp" || true
      cat "$tmp" > "$rc"
      rm -f "$tmp"
    fi
  done
  systemctl --user daemon-reload 2>/dev/null || true
  echo "Removed unit, env files and ~/.bashrc line. Kept: $CHQ_DIR/config.json, $DEST."
  echo "claudeHQ hooks remain in ~/.claude/settings.json. Remove them with:"
  echo "  node -e \"import('$DEST/packages/agent/dist/hooks-config.js').then(m => m.removeHooksConfig('${prev_hub:-<hub-url>}'))\""
  exit 0
fi

[ -n "$hub_url" ] && [ -n "$machine_id" ] || usage
case "$hub_url" in ws://*|wss://*) ;; *) die "--hub-url must start with ws:// or wss://" ;; esac
[[ "$machine_id" =~ ^[A-Za-z0-9._-]+$ ]] || die "--machine-id may contain only letters, digits, . _ -"
project_root="${project_root/#\~/$HOME}"
[ -d "$project_root" ] || die "project root not found: $project_root"
[[ "$hub_url" =~ ^[A-Za-z0-9:/._-]+$ ]] || die "--hub-url contains unsupported characters"
[[ "$project_root" =~ ^[A-Za-z0-9/._\ -]+$ ]] || die "--project-root contains unsupported characters"

# Tokens: --enroll exchanges a one-time code at the hub; otherwise env first, then a prompt without echo.
if [ "$enroll" -eq 1 ]; then
  command -v node >/dev/null || die "node not found on PATH"
  enroll_code="${CHQ_ENROLL_CODE:-}"
  if [ -z "$enroll_code" ]; then read -rsp "Enrolment code: " enroll_code; echo; fi
  [[ "$enroll_code" =~ ^[A-Za-z0-9\ -]{1,64}$ ]] || die "enrolment code missing or malformed"
  # ws:// -> http://, wss:// -> https://. Code and ids go via env, never argv; the reply is never printed.
  http_url="http${hub_url#ws}"
  enrolled="$(CHQ_ENROLL_CODE="$enroll_code" CHQ_ENROLL_MACHINE="$machine_id" CHQ_ENROLL_URL="${http_url%/}/api/enroll" node -e '
const { CHQ_ENROLL_CODE: code, CHQ_ENROLL_MACHINE: machineId, CHQ_ENROLL_URL: url } = process.env;
(async () => {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, machineId }),
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) { console.error("enrol failed: hub answered HTTP " + res.status + (res.status === 401 ? " (code invalid, expired or already used)" : "")); process.exit(1); }
  const { agentToken, hookToken } = await res.json();
  if (typeof agentToken !== "string" || typeof hookToken !== "string") { console.error("enrol failed: unexpected hub reply"); process.exit(1); }
  process.stdout.write(agentToken + "\n" + hookToken + "\n");
})().catch((e) => { console.error("enrol failed: " + (e && e.message ? e.message : "request error")); process.exit(1); });
')" || die "enrolment failed"
  agent_token="$(printf '%s\n' "$enrolled" | sed -n 1p)"
  hook_token="$(printf '%s\n' "$enrolled" | sed -n 2p)"
  unset enrolled enroll_code
else
  agent_token="${CHQ_AGENT_TOKEN:-}"
  hook_token="${CHQ_HOOK_TOKEN:-}"
  if [ -z "$agent_token" ]; then read -rsp "CHQ_AGENT_TOKEN: " agent_token; echo; fi
  if [ -z "$hook_token" ]; then read -rsp "CHQ_HOOK_TOKEN: " hook_token; echo; fi
fi
[ -n "$agent_token" ] && [ -n "$hook_token" ] || die "both tokens are required"
# Values land unquoted in systemd env files and single-quoted in shell; keep them to a safe charset.
for t in "$agent_token" "$hook_token"; do
  [[ "$t" =~ ^[A-Za-z0-9._~+/=-]+$ ]] || die "tokens may contain only A-Z a-z 0-9 . _ ~ + / = -"
done

# Preflight
command -v node >/dev/null || die "node not found on PATH"
node_major="$(node -p 'process.versions.node.split(".")[0]')"
[ "$node_major" -ge 24 ] || die "node >= 24 required (found $node_major); activate it via mise"
claude_bin="$(command -v claude)" || die "claude not found on PATH"
command -v corepack >/dev/null || die "corepack not found (ships with node)"

# Install the source tree
# .git is not copied, so capture the commit before the tar.
build_id="$(git -C "$SRC_DIR" rev-parse --short HEAD 2>/dev/null || echo unknown)"
if [ "$SRC_DIR" != "$DEST" ]; then
  mkdir -p "$DEST"
  tar -C "$SRC_DIR" --exclude=./.git --exclude=node_modules --exclude=dist --exclude=.turbo --exclude=.nuxt --exclude=.output -cf - . \
    | tar -C "$DEST" -xf -
fi
(
  cd "$DEST"
  # turbo looks up a `pnpm` binary on PATH; when there is none, give it corepack's shim.
  if ! command -v pnpm >/dev/null; then
    shim_dir="$(mktemp -d)"
    trap 'rm -rf "$shim_dir"' EXIT
    corepack enable --install-directory "$shim_dir" pnpm
    PATH="$shim_dir:$PATH"
  fi
  corepack pnpm install --frozen-lockfile
  corepack pnpm turbo build --filter='@chq/agent...'
)
[ -f "$DEST/packages/agent/dist/cli.js" ] || die "build did not produce packages/agent/dist/cli.js"
node -e '
const [out, buildId] = process.argv.slice(1);
require("node:fs").writeFileSync(out, JSON.stringify({ buildId }) + "\n");
' "$DEST/packages/agent/dist/build-info.json" "$build_id"

umask 077
mkdir -p "$CHQ_DIR" "$CFG_DIR" "$(dirname "$ENVD_FILE")" "$UNIT_DIR"

# Agent config (no secrets)
node -e '
const [out, machineId, hubUrl, defaultCwd, claudeBinary] = process.argv.slice(1);
require("node:fs").writeFileSync(out, JSON.stringify({ machineId, displayName: machineId, hubUrl, defaultCwd, claudeBinary }, null, 2) + "\n", { mode: 0o600 });
' "$CHQ_DIR/config.json" "$machine_id" "$hub_url" "$project_root" "$claude_bin"

# Service environment (systemd EnvironmentFile: plain KEY=value)
cat > "$ENV_FILE" <<EOF
CHQ_AGENT_TOKEN=$agent_token
CHQ_HOOK_TOKEN=$hook_token
CHQ_MACHINE_ID=$machine_id
CHQ_AGENT_HUB_URL=$hub_url
EOF

# Hook env for every Claude process: systemd user manager (covers `claude daemon` under systemd --user)...
cat > "$ENVD_FILE" <<EOF
CHQ_HOOK_TOKEN=$hook_token
CHQ_MACHINE_ID=$machine_id
EOF
# ...and interactive shells.
cat > "$HOOK_ENV" <<EOF
export CHQ_HOOK_TOKEN='$hook_token' CHQ_MACHINE_ID='$machine_id'
EOF
# ...and non-interactive ssh (`ssh host claude --bg ...` and the claude daemon it spawns), when
# sshd allows it (PermitUserEnvironment CHQ_HOOK_TOKEN,CHQ_MACHINE_ID). Other lines are kept.
SSH_ENV="$HOME/.ssh/environment"
mkdir -p "$HOME/.ssh"
{ [ -f "$SSH_ENV" ] && grep -vE '^CHQ_(HOOK_TOKEN|MACHINE_ID)=' "$SSH_ENV" || true
  printf 'CHQ_HOOK_TOKEN=%s\nCHQ_MACHINE_ID=%s\n' "$hook_token" "$machine_id"; } > "$SSH_ENV.tmp"
mv "$SSH_ENV.tmp" "$SSH_ENV"
chmod 600 "$ENV_FILE" "$ENVD_FILE" "$HOOK_ENV" "$CHQ_DIR/config.json" "$SSH_ENV"
if ! { [ -f "$BASHRC" ] && grep -qF "$BASHRC_MARK" "$BASHRC"; }; then
  printf '[ -f "$HOME/.config/chq/hook.env" ] && . "$HOME/.config/chq/hook.env" %s\n' "$BASHRC_MARK" >> "$BASHRC"
fi
# Opt-in claude() wrapper; guarded with [ -f ] so a removed $DEST never breaks shell startup.
if [ "$shell_wrapper" -eq 1 ]; then
  for rc in "$BASHRC" "$ZSHRC"; do
    # ~/.bashrc is always managed; ~/.zshrc only when the user already has one.
    [ "$rc" = "$BASHRC" ] || [ -f "$rc" ] || continue
    if ! { [ -f "$rc" ] && grep -qF "$WRAP_MARK" "$rc"; }; then
      printf '[ -f "$HOME/.local/share/claudehq/deploy/shell/claude-tmux.sh" ] && . "$HOME/.local/share/claudehq/deploy/shell/claude-tmux.sh" %s\n' "$WRAP_MARK" >> "$rc"
    fi
  done
fi

install -m 644 "$DEST/deploy/systemd/chq-agent.service" "$UNIT"
systemctl --user daemon-reload

if ! loginctl enable-linger "$USER"; then
  echo "warning: could not enable linger (needs polkit/sudo). Run: sudo loginctl enable-linger $USER" >&2
fi

systemctl --user enable chq-agent
# restart (not just start) so a re-install picks up the rebuilt agent
systemctl --user restart chq-agent
systemctl --user --no-pager status chq-agent || true

cat <<EOF

Installed. Next steps:
  - Restart any running Claude supervisor so background sessions pick up the hook env:
      claude daemon stop
  - Open a new shell (or: . $HOOK_ENV) for interactive claude sessions.
  - Logs: journalctl --user -u chq-agent -f
EOF
