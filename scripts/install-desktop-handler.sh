#!/usr/bin/env bash
# Install the chq:// link handler on a laptop so the dashboard's "Open in terminal" link opens a terminal over ssh.
#   install-desktop-handler.sh [--host <machine>=<ssh-target>]...
#   install-desktop-handler.sh --uninstall
# Writes only under ~/.local/bin, ~/.local/share/applications and ~/.config/chq (never /usr, never ~/.config/hypr).
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
HANDLER_SRC="$SRC_DIR/deploy/desktop/chq-open"
DESKTOP_SRC="$SRC_DIR/deploy/desktop/chq-open.desktop"
BIN_DIR="$HOME/.local/bin"
BIN="$BIN_DIR/chq-open"
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
DESKTOP="$APP_DIR/chq-open.desktop"
CFG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/chq"
HOSTS="$CFG_DIR/hosts"
MIMEAPPS="${XDG_CONFIG_HOME:-$HOME/.config}/mimeapps.list"

die() { echo "error: $*" >&2; exit 1; }

usage() {
  cat >&2 <<EOF2
usage: $0 [--host <machine>=<ssh-target>]...
       $0 --uninstall
--host adds or replaces that machine's line in $HOSTS (repeatable).
EOF2
  exit 2
}

[ "$(id -u)" -ne 0 ] || die "refusing to run as root (the handler belongs to your desktop user)"

uninstall=0
hosts_in=()
while [ $# -gt 0 ]; do
  case "$1" in
    --host) [ $# -ge 2 ] || usage; hosts_in+=("$2"); shift 2 ;;
    --uninstall) uninstall=1; shift ;;
    -h|--help) usage ;;
    *) usage ;;
  esac
done
[ "$uninstall" -eq 0 ] || [ "${#hosts_in[@]}" -eq 0 ] || usage

# Same patterns chq-open enforces, so a line written here is never one it would refuse.
machines=() targets=()
for h in ${hosts_in[@]+"${hosts_in[@]}"}; do
  [[ "$h" =~ ^([^=]+)=([^=]+)$ ]] || die "--host '$h': expected <machine>=<ssh-target>"
  m="${BASH_REMATCH[1]}" t="${BASH_REMATCH[2]}"
  [[ "$m" =~ ^[A-Za-z0-9._-]{1,64}$ ]] && [[ "$m" != -* ]] || die "--host '$h': invalid machine name"
  [[ "$t" =~ ^[A-Za-z0-9._@-]{1,128}$ ]] && [[ "$t" != -* ]] || die "--host '$h': invalid ssh target"
  machines+=("$m") targets+=("$t")
done

refresh_db() {
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database "$APP_DIR" || echo "warn: update-desktop-database failed" >&2
  else
    echo "warn: update-desktop-database not found; the desktop entry may not be picked up until next login" >&2
  fi
}

if [ "$uninstall" -eq 1 ]; then
  rm -f "$BIN" "$DESKTOP"
  # xdg-mime has no "unset": drop our line from the user's mimeapps.list.
  if [ -f "$MIMEAPPS" ]; then
    tmp="$(mktemp)"
    grep -vxF 'x-scheme-handler/chq=chq-open.desktop' "$MIMEAPPS" > "$tmp" || true
    cat "$tmp" > "$MIMEAPPS"
    rm -f "$tmp"
  fi
  [ -d "$APP_DIR" ] && refresh_db
  echo "removed: $BIN"
  echo "removed: $DESKTOP"
  echo "removed: x-scheme-handler/chq default in $MIMEAPPS"
  echo "kept:    $HOSTS"
  exit 0
fi

[ -f "$HANDLER_SRC" ] && [ -f "$DESKTOP_SRC" ] || die "missing deploy/desktop files under $SRC_DIR"

mkdir -p "$BIN_DIR" "$APP_DIR" "$CFG_DIR"
install -m 0755 "$HANDLER_SRC" "$BIN"
sed "s|@CHQ_OPEN@|$BIN|g" "$DESKTOP_SRC" > "$DESKTOP"
chmod 0644 "$DESKTOP"

if [ ! -f "$HOSTS" ]; then
  cat > "$HOSTS" <<EOF2
# chq-open hosts map: one 'machine=ssh-target' per line ('#' starts a comment).
# machine is the machine id shown in the dashboard; ssh-target is what 'ssh' should connect to.
# Example: mybox=user@mybox.example
EOF2
fi

for ((i = 0; i < ${#machines[@]}; i++)); do
  m="${machines[$i]}" t="${targets[$i]}"
  tmp="$(mktemp)"
  while IFS= read -r line || [ -n "$line" ]; do
    body="${line%%#*}"
    if [[ "$body" =~ ^[[:space:]]*([^=[:space:]]+)[[:space:]]*=[[:space:]]*([^[:space:]]+)[[:space:]]*$ ]] && [ "${BASH_REMATCH[1]}" = "$m" ]; then
      continue
    fi
    printf '%s\n' "$line"
  done < "$HOSTS" > "$tmp"
  printf '%s=%s\n' "$m" "$t" >> "$tmp"
  cat "$tmp" > "$HOSTS"
  rm -f "$tmp"
done

if command -v xdg-mime >/dev/null 2>&1; then
  xdg-mime default chq-open.desktop x-scheme-handler/chq || echo "warn: xdg-mime failed to register x-scheme-handler/chq" >&2
else
  echo "warn: xdg-mime not found; set the default handler for x-scheme-handler/chq to chq-open.desktop yourself" >&2
fi
refresh_db

echo "installed: $BIN"
echo "installed: $DESKTOP"
echo "hosts:     $HOSTS"
[ "${#machines[@]}" -gt 0 ] || echo "note: no --host given; add 'machine=ssh-target' lines to $HOSTS or re-run with --host"
echo "test link: chq://attach?machine=${machines[0]:-devbox}&kind=tmux&socket=chq&pane=1"
echo "  (dry run: CHQ_OPEN_DRY_RUN=1 $BIN 'chq://attach?machine=${machines[0]:-devbox}&kind=tmux&socket=chq&pane=1')"
