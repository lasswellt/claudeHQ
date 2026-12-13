#!/usr/bin/env bash
# Tests deploy/desktop/chq-open with stub ssh/launchers on PATH. One line per case; exit code = failures.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
H="$ROOT/deploy/desktop/chq-open"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/bin" "$TMP/cfg/chq"
LOG="$TMP/log"
printf '# comment\ndevbox=devbox\nlaptop = me@laptop.lan # trailing\nbad=-oProxyCommand\n' > "$TMP/cfg/chq/hosts"

# Stubs log "<name>" then one argv entry per line, then "--END--".
for name in ssh omarchy-launch-or-focus-tui xdg-terminal-exec notify-send; do
  cat > "$TMP/bin/$name" <<STUB
#!/usr/bin/env bash
{ echo "$name"; printf '%s\n' "\$@"; echo "--END--"; } >> "$LOG"
STUB
  chmod +x "$TMP/bin/$name"
done
# setsid is a real binary; keep it reachable on a restricted PATH.
ln -s "$(type -P setsid)" "$TMP/bin/setsid"
ln -s "$(type -P bash)" "$TMP/bin/bash"
ln -s "$(type -P env)" "$TMP/bin/env"

fail=0
check() { if [ "$2" -eq 0 ]; then echo "ok   $1"; else echo "FAIL $1"; fail=$((fail + 1)); fi; }
has() { grep -qxF -- "$1" "$LOG"; }
launched() { grep -qxE "ssh|omarchy-launch-or-focus-tui|xdg-terminal-exec" "$LOG"; }

# run <url> [PATH-dir]: real run (not dry) with stubs.
run() {
  : > "$LOG"
  env -i HOME="$TMP" XDG_CONFIG_HOME="$TMP/cfg" PATH="${2:-$TMP/bin}" "$H" "$1" >/dev/null 2>"$TMP/err"
  rc=$?
}
dry() { # url -> stdout; sets rc
  out="$(env -i HOME="$TMP" XDG_CONFIG_HOME="$TMP/cfg" PATH="$TMP/bin" CHQ_OPEN_DRY_RUN=1 "$H" "$1" 2>/dev/null)"
  rc=$?
}

B='chq://attach?machine=devbox'
UUID=0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d

run "$B&kind=tmux&socket=chq&target=chq-1234abcd"
[ $rc -eq 0 ] && has omarchy-launch-or-focus-tui && has --app-id=chq.devbox.chq.chq-1234abcd.w && has ssh && has -t && has devbox && has tmux && has -L && has attach && has =chq-1234abcd
check "valid tmux target launches omarchy launcher with ssh tmux -L chq attach" $?

run "$B&kind=tmux&socket=chq&target=chq-1234abcd-ab12"
[ $rc -eq 0 ] && has =chq-1234abcd-ab12
check "valid target with pane suffix" $?

run "$B&kind=tmux&socket=chq&pane=17"
[ $rc -eq 0 ] && has '%17' && has --app-id=chq.devbox.chq.pane-17.w
check "valid pane" $?

run "$B&kind=bg&id=$UUID"
[ $rc -eq 0 ] && has claude && has attach && has "${UUID:0:8}" && ! has "$UUID" && has "--app-id=chq.devbox.bg.$UUID.w"
check "valid bg" $?

run "$B&kind=tmux&socket=default&pane=3"
[ $rc -eq 0 ] && ! has -L
check "default socket omits -L" $?

run "chq://attach?machine=laptop&kind=tmux&socket=chq&pane=3"
[ $rc -eq 0 ] && has me@laptop.lan
check "hosts file with spaces and trailing comment" $?

mkdir -p "$TMP/bin2"
for n in ssh xdg-terminal-exec notify-send setsid bash env; do cp -P "$TMP/bin/$n" "$TMP/bin2/$n"; done
run "$B&kind=tmux&socket=chq&pane=3" "$TMP/bin2"
sleep 0.3
[ $rc -eq 0 ] && has xdg-terminal-exec && has -e && has --app-id=chq.devbox.chq.pane-3.w && ! has omarchy-launch-or-focus-tui
check "fallback to xdg-terminal-exec" $?

refuse() { # name url
  run "$2"
  [ $rc -ne 0 ] && ! launched
  check "refuse: $1" $?
}
refuse "unknown machine" "chq://attach?machine=nope&kind=tmux&socket=chq&pane=3"
refuse "hosts target leading dash" "chq://attach?machine=bad&kind=tmux&socket=chq&pane=3"
refuse "bad target" "$B&kind=tmux&socket=chq&target=chq-XYZ"
refuse "target and pane together" "$B&kind=tmux&socket=chq&target=chq-1234abcd&pane=3"
refuse "leading dash" "$B&kind=tmux&socket=chq&target=-oProxyCommand"
refuse "leading dash machine" "chq://attach?machine=-x&kind=tmux&socket=chq&pane=3"
refuse "semicolon" "$B&kind=tmux&socket=chq&target=chq-1234abcd;id"
refuse "command substitution" "$B&kind=tmux&socket=chq&target=\$(id)"
refuse "backticks" "$B&kind=tmux&socket=chq&target=\`id\`"
refuse "space" "$B&kind=tmux&socket=chq&pane=3 4"
refuse "percent-encoding" "$B&kind=tmux&socket=chq&pane=%33"
refuse "unknown param" "$B&kind=tmux&socket=chq&pane=3&x=1"
refuse "repeated param" "$B&kind=tmux&socket=chq&pane=3&pane=4"
refuse "wrong scheme" "http://attach?machine=devbox&kind=tmux&socket=chq&pane=3"
refuse "wrong action" "chq://detach?machine=devbox&kind=tmux&socket=chq&pane=3"
refuse "bad socket" "$B&kind=tmux&socket=evil&pane=3"
refuse "bad kind" "$B&kind=zsh&id=$UUID"
refuse "bad uuid" "$B&kind=bg&id=ABC"
refuse "uppercase uuid" "$B&kind=bg&id=${UUID^^}"
refuse "no params" "chq://attach?"

# App ids: one session each, none a \b-prefix of another.
dry "$B&kind=tmux&socket=chq&pane=5"; a1="$(grep -- --app-id= <<<"$out")"
dry "chq://attach?machine=laptop&kind=tmux&socket=chq&pane=5"; a2="$(grep -- --app-id= <<<"$out")"
dry "$B&kind=tmux&socket=default&pane=5"; a3="$(grep -- --app-id= <<<"$out")"
[ -n "$a1" ] && [ "$a1" != "$a2" ] && [ "$a1" != "$a3" ] && [ "$a2" != "$a3" ]
check "same pane on two machines and two sockets -> distinct app ids" $?

dry "$B&kind=tmux&socket=chq&target=chq-1234abcd"; i1="$(grep -- --app-id= <<<"$out")"; i1="${i1#--app-id=}"
dry "$B&kind=tmux&socket=chq&target=chq-1234abcd-ab12"; i2="$(grep -- --app-id= <<<"$out")"; i2="${i2#--app-id=}"
! grep -qE "\\b${i1//./\\.}\\b" <<<"$i2" && ! grep -qE "\\b${i2//./\\.}\\b" <<<"$i1"
check "app ids chq-1234abcd vs chq-1234abcd-ab12 do not match each other under \\b<id>\\b" $?

dry "$B&kind=tmux&socket=chq&target=chq-1234abcd"
[ $rc -eq 0 ] && [ "$(sed -n 2p <<<"$out")" = "--app-id=chq.devbox.chq.chq-1234abcd.w" ] && grep -qx -- '=chq-1234abcd' <<<"$out"
check "dry run prints argv one per line, exit 0" $?
: > "$LOG"; dry "$B&kind=tmux&socket=chq&pane=1"
! launched; check "dry run launches nothing" $?

# Refusals in dry-run mode never call notify-send.
: > "$LOG"; env -i HOME="$TMP" XDG_CONFIG_HOME="$TMP/cfg" PATH="$TMP/bin" CHQ_OPEN_DRY_RUN=1 "$H" 'chq://attach?machine=nope&kind=tmux&socket=chq&pane=1' >/dev/null 2>&1
! has notify-send; check "dry-run refusal does not call notify-send" $?
run "chq://attach?machine=nope&kind=tmux&socket=chq&pane=1"
has notify-send; check "real refusal calls notify-send" $?

bash -n "$H"; check "bash -n chq-open" $?

# --- install-desktop-handler.sh: temp HOME, stub xdg-mime/update-desktop-database, never the real home ---
I="$ROOT/scripts/install-desktop-handler.sh"
bash -n "$I"; check "bash -n install-desktop-handler.sh" $?
IH="$TMP/ihome"; IB="$TMP/ibin"; ILOG="$TMP/ilog"
mkdir -p "$IH" "$IB"
for name in xdg-mime update-desktop-database; do
  printf '#!/usr/bin/env bash\necho "%s $*" >> "%s"\n' "$name" "$ILOG" > "$IB/$name"
  chmod +x "$IB/$name"
done
for n in bash env sed grep cat rm mkdir mktemp install chmod dirname id; do ln -sf "$(type -P $n)" "$IB/$n"; done
inst() { env -i HOME="$IH" PATH="$IB" "$BASH" "$I" "$@" >"$TMP/iout" 2>"$TMP/ierr"; }
IHOSTS="$IH/.config/chq/hosts"

: > "$ILOG"
inst --host devbox=me@devbox.lan
[ $? -eq 0 ] && [ -x "$IH/.local/bin/chq-open" ] && [ -f "$IH/.local/share/applications/chq-open.desktop" ]
check "install writes handler and desktop entry" $?
grep -qxF "Exec=$IH/.local/bin/chq-open %u" "$IH/.local/share/applications/chq-open.desktop" && ! grep -q '@CHQ_OPEN@' "$IH/.local/share/applications/chq-open.desktop"
check "desktop Exec has the absolute installed path" $?
grep -qxF 'devbox=me@devbox.lan' "$IHOSTS" && head -n1 "$IHOSTS" | grep -q '^#'
check "hosts file has comment header and the --host line" $?
grep -qxF 'xdg-mime default chq-open.desktop x-scheme-handler/chq' "$ILOG" && grep -q '^update-desktop-database ' "$ILOG"
check "xdg-mime and update-desktop-database ran" $?
grep -q 'chq://attach?machine=devbox' "$TMP/iout"; check "prints a test link" $?

before="$(cat "$IHOSTS")"; inst --host devbox=me@devbox.lan
[ $? -eq 0 ] && [ "$(cat "$IHOSTS")" = "$before" ]
check "re-run is idempotent" $?

printf 'other=keep@me\n' >> "$IHOSTS"
inst --host devbox=new@devbox.lan
[ $? -eq 0 ] && grep -qxF 'devbox=new@devbox.lan' "$IHOSTS" && ! grep -qF 'me@devbox.lan' "$IHOSTS" && grep -qxF 'other=keep@me' "$IHOSTS" && [ "$(grep -c '^devbox=' "$IHOSTS")" -eq 1 ]
check "--host replaces only that machine's line" $?
inst
[ $? -eq 0 ] && grep -qxF 'other=keep@me' "$IHOSTS"
check "install without --host keeps existing hosts" $?

before="$(cat "$IHOSTS")"
for bad in 'x=-oProxyCommand' '-x=host' 'a b=host' 'noequals' 'm=h;id' 'm=$(id)'; do
  inst --host "$bad"; [ $? -ne 0 ] && [ "$(cat "$IHOSTS")" = "$before" ]
  check "bad --host refused: $bad" $?
done

# A machine with no xdg-mime still installs, with a warning.
mkdir -p "$TMP/ibin2"; for n in bash env sed grep cat rm mkdir mktemp install chmod dirname id; do ln -sf "$(type -P $n)" "$TMP/ibin2/$n"; done
env -i HOME="$TMP/ihome2" PATH="$TMP/ibin2" "$BASH" "$I" >"$TMP/iout" 2>"$TMP/ierr"
[ $? -eq 0 ] && grep -q 'xdg-mime not found' "$TMP/ierr" && [ -x "$TMP/ihome2/.local/bin/chq-open" ]
check "missing xdg-mime warns and still installs" $?

inst --uninstall
[ $? -eq 0 ] && [ ! -e "$IH/.local/bin/chq-open" ] && [ ! -e "$IH/.local/share/applications/chq-open.desktop" ] && [ -f "$IHOSTS" ]
check "--uninstall removes both files, keeps hosts" $?
inst --uninstall; check "--uninstall twice is fine" $?

exit "$fail"
