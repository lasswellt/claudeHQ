---
title: 'Attaching a Local Omarchy Terminal to claudeHQ Sessions'
date: 2026-12-13
tags: [dashboard, agent, hub, tmux, terminal, omarchy, url-scheme, ssh, desktop]
status: complete
related: [terminal-passthrough, move-sessions-to-devbox, mobile-friendly-dashboard]
packages: [agent, hub, dashboard, shared]
---

# Attaching a Local Omarchy Terminal to claudeHQ Sessions

## Summary

Sessions hosted by claudeHQ in `tmux -L chq` on devbox can be used from the laptop's own terminal, the same way as a
local session. `ssh -t devbox tmux -L chq attach -t =<name>` works today: it was tested from apoapsis, it draws the
live session, and it turns on extended keys. Two pieces are missing:

- **The dashboard cannot build that command.** The tmux socket and session name never leave the agent.
- **Nothing on the laptop opens a terminal from a link.**

Recommendation:

1. Carry the tmux target (and the bg session id) to the dashboard.
2. Add a **Terminal** button on the session page. It shows the exact command with Copy, an **Open in terminal**
   `chq://` link, and one-time setup instructions.
3. Ship a small, strictly validating `chq://` handler for the laptop. On Omarchy it opens or focuses a foot window
   through `omarchy launch or focus tui`.

## Research Questions

1. What command attaches a local terminal to each kind of claudeHQ session, and does it behave like a local session?
2. How can a browser button open that command in a terminal on an Omarchy laptop, and what does Chrome require?
3. What must the agent, hub and dashboard carry so the button shows the exact command?
4. What happens when the dashboard and a real terminal are attached at the same time?
5. What does the "give me the instructions" panel need to say, and how is it kept safe?

## Findings

### 1. The attach command per session kind

| Session                              | How it runs on devbox                              | Local attach command                             | Status                                                                                                      |
| ------------------------------------ | -------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| Moved or rehosted interactive Claude | `tmux -L chq`, session `chq-<id8>`                 | `ssh -t devbox tmux -L chq attach -t =chq-<id8>` | **Tested** from apoapsis (read-only attach under `script`): screen drawn, `ESC[>4;2m` extended keys enabled |
| `claude --bg` (agent view)           | Claude daemon on devbox                            | `ssh -t devbox claude attach <session-id>`       | Documented for `claude attach`; not tested over ssh                                                         |
| Plain tmux pane (`kind=terminal`)    | `tmux -L chq` (or the default socket when exposed) | `ssh -t devbox tmux -L chq attach -t %<pane>`    | Untested                                                                                                    |
| Legacy node-pty (`source=hub`)       | Agent-owned PTY                                    | none                                             | Not attachable outside the dashboard                                                                        |

Parity with a local terminal:

- **Keys.** Omarchy sets foot's `term=xterm-256color` (`~/.config/foot/foot.ini:3`). That matches the
  `terminal-features 'xterm*:extkeys'` line in `deploy/tmux/chq.conf`, so Shift+Enter reaches Claude as it does
  locally. devbox also has foot's terminfo (ncurses 6.6).
- **Look.** `status off`, `mouse on`, `allow-passthrough on` and `escape-time 0` are already set, so the pane looks like
  a plain Claude terminal, including notifications.
- **Hook environment.** It stays devbox's own. Keystrokes come from the laptop, but hooks fire on devbox as `devbox`.

### 2. Launching a terminal from the browser

- **Omarchy primitives** (read from `/usr/share/omarchy/bin`):
  - `omarchy launch tui --app-id=<id> <cmd…>` runs `xdg-terminal-exec --app-id=<id> -e <cmd>`, which opens foot on
    this laptop.
  - `omarchy launch or focus tui --app-id=<id> <cmd…>` first looks for a Hyprland window whose class or title matches
    `<id>` and focuses it. So a second click goes back to the existing window instead of opening a duplicate attach.
  - It builds its launch command as a string and `eval`s it. Arguments must therefore be validated to a safe
    character set before they reach it.
- **Custom URL schemes on Linux** go through `x-scheme-handler/<scheme>` in a `.desktop` file. Claude Code already
  registers one this way (`claude-code-url-handler.desktop` → `claude --handle-uri %u`).
- **Chrome** is the default browser.
  - A link to an external scheme shows "Open <program>?" with Open and Cancel.
  - An "Always allow <origin> to open links of this type" checkbox appears only for a potentially trustworthy origin
    (HTTPS or localhost). The dashboard is served over HTTPS (`claudehq.levz.com`), so it qualifies.
  - The launch must come from a user gesture. A plain `<a href="chq://…">` click is the reliable form.
  - The page cannot tell whether the handler is installed.

  Sources: [external_protocol_handler.cc](https://chromium.googlesource.com/chromium/src/+/main/chrome/browser/external_protocol/external_protocol_handler.cc),
  [external_protocol_dialog.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/chrome/browser/ui/views/external_protocol_dialog.cc).

- **Claude Code's own deep links do not help.** `claude-cli://open` only takes `q`, `cwd` and `repo`, always opens on
  the clicking machine, and cannot resume or attach. Claude Desktop's `claude://code/new?ssh_host=` starts a _new_
  remote session. ([deep links](https://code.claude.com/docs/en/deep-links),
  [desktop ssh links](https://code.claude.com/docs/en/desktop#open-an-ssh-session-from-a-link))
- **Past handler exploits** were argument injection: URL text became command-line flags
  ([ms-officecmd](https://positive.security/blog/ms-officecmd-rce),
  [CVE-2019-9794](https://nvd.nist.gov/vuln/detail/CVE-2019-9794)). Claude Desktop's ssh links show the safe pattern:
  named parameters only, allowlisted hosts, no values starting with `-`, no command in the link, and a confirmation step.

### 3. What claudeHQ carries today

From the codebase analysis:

- **Session data stops short of tmux.** Sessions reach the dashboard with `id` (equal to the Claude session id for
  agent-view sessions), `machine_id`, `source`, `kind`, `attachable` and `cwd`
  (`hub/src/dal.ts:596-600`, migration 019). Tmux socket, session name and pane id stay in the agent's memory
  (`agent/src/tmux.ts:15-28`, `daemon.ts:688, 742`). `agentViewSessionSchema` has no field for them
  (`shared/src/protocol.ts:193-205`). The dashboard cannot tell an interactive session in tmux from a bg one, because
  `attachable` is true for both (`daemon.ts:699`).
- **The session name is a convention, not data.** Rehost names it `chq-<id8>`, plus a random suffix on collision
  (`rehost.ts:153-158`), and `chq-hop` uses the same name. The agent does not report it.
- **No machine has an ssh target.** The `machines` table has `id`, `display_name`, `meta {version, os, arch}` and
  `capabilities`. Machine routes are read-only (`hub/src/routes/machines.ts`), and `agentConfigSchema` has no ssh field.
  `machine_id` often equals the hostname (`hooks-config.ts:19`), and `devbox` resolves through `~/.ssh/config` on the
  laptop. That works by coincidence, not by design.
- **The session page has a natural slot.** Header buttons live in `pages/sessions/[id].vue:316-343`. Inline panels use
  `type Panel = 'stop' | 'resume' | null` with `ConsoleConfirmStrip` (`:24-26, 346-382`). Nothing in the dashboard uses
  the clipboard yet.

### 4. Dashboard and real terminal attached together

- With `window-size latest`, the client with the most recent activity sets the window size
  ([tmux(1)](https://man7.org/linux/man-pages/man1/tmux.1.html)).
- The agent already attaches the dashboard with `-f ignore-size` when another client is present at attach time
  (`agent/src/tmux-attach.ts:28-40`). "Fit" turns that off (`tmux.ts:209-216`).
- **Gap:** if the dashboard attached first, it still counts for size when the laptop terminal joins later. Each side
  typing then flips the window between the two sizes. That is the flip-flop documented in `terminal-passthrough`.
- Never use `attach -d` from the laptop, because it detaches every other client, including the dashboard.

## Analysis

- **The transport is solved.** ssh plus tmux gives a real terminal with full key parity and no new server code.
  Everything left is discoverability (knowing the exact command) and convenience (one click).
- **The command must come from data, not guesses.** `chq-<id8>` is right today for hopped and rehosted sessions, but
  collisions, plain panes and bg sessions all break the guess. The agent knows the exact pane, so it should report it.
- **The ssh target belongs to the viewer, not the hub.** Only the laptop knows how it reaches devbox: an ssh alias, a
  Tailscale name, a user. The dashboard should show a default (machine id, or an `sshHost` the agent reports) and keep
  a per-browser override. The local handler maps machine ids to ssh targets itself, so a link never carries a host.
- **The link carries ids, never commands.** `chq://attach?machine=devbox&session=<uuid>` would be ideal, but then the
  handler must ask devbox what to attach to. Carrying `kind` and the tmux target (both strictly validated) keeps the
  handler simple, with no hub call and no token on the laptop.
- **Instructions are the fallback for every case the link cannot cover:** a phone, another OS, a handler not yet
  installed, or Chrome's prompt dismissed. That is why the button opens an instructions panel rather than only firing
  a link.

## Recommendations

1. **Report the attach target** (small; shared, agent, hub).
   - Add an optional `tmux: { socket, session, pane }` to `agentViewSessionSchema` and fill it from `findPaneForPid`
     (`daemon.ts:688-704`) and terminal panes (`:735`).
   - Store it in a `tmux_target` JSON column (new migration) and include it in `parseSessionRow`.
   - Optionally add `sshHost` to `agentConfigSchema` and `agent:register` (default: `os.hostname()`), stored on the
     machine row.
2. **Terminal button and panel on the session page** (small to medium; dashboard).
   - Show it when the session is agent-view and either has a `tmux_target` or is `kind=bg`.
   - Add a `Panel` value `'terminal'` next to `stop` and `resume`, rendered as a console strip with:
     - **Command** in a monospace box with **Copy** (`navigator.clipboard.writeText`), built from
       `ssh -t <host> tmux -L <socket> attach -t =<session>`, or `ssh -t <host> claude attach <id>` for bg sessions.
       `<host>` defaults to `sshHost ?? machine_id`, with an inline "ssh host" field saved in `localStorage` per machine.
     - **Open in terminal**: an `<a href>` to `chq://attach?machine=…&kind=tmux&socket=…&target=…` (or `kind=bg&id=…`).
     - **Set up one-click open on this laptop** (collapsed): the install command from recommendation 3; a note that
       Chrome asks once and that ticking "Always allow claudehq.levz.com" removes the prompt; and the manual fallback
       (any terminal: paste the command).
     - A one-line warning: "Your terminal takes over the window size while you type in it; use Fit in the dashboard to
       take it back."
   - Hide the panel for legacy node-pty sessions, and on touch devices show Copy only.
3. **Laptop handler `chq-open`** (small; shipped in `deploy/desktop/` with `scripts/install-desktop-handler.sh`).
   - `chq-open %u` parses only the `attach` action and the parameters `machine`, `kind`, `socket`, `target` and `id`.
   - It validates each one: `machine` matches `^[A-Za-z0-9._-]{1,64}$`, `socket` matches `^(chq|default)$`, `target`
     matches `^(chq-[0-9a-f]{8}(-[0-9a-f]{4})?|%[0-9]+)$`, and `id` must be a UUID. Any value starting with `-` is
     rejected.
   - It maps `machine` to an ssh target through `~/.config/chq/hosts` (`devbox=devbox`). Unknown machines are refused
     with a notification.
   - On Omarchy it execs `omarchy-launch-or-focus-tui --app-id=chq.<target> ssh -t <host> tmux -L <socket> attach -t =<target>`.
     Elsewhere it uses `xdg-terminal-exec ssh -t …` with arguments passed as an array, never through a shell.
   - The installer writes `~/.local/bin/chq-open` and `~/.local/share/applications/chq-open.desktop`
     (`MimeType=x-scheme-handler/chq;`), then runs `xdg-mime default chq-open.desktop x-scheme-handler/chq` and
     `update-desktop-database ~/.local/share/applications`. None of this touches `/usr/share/omarchy` or `~/.config/hypr`.
4. **Re-plan the dashboard's size flag when the client set changes** (small; agent). When the tmux `client-attached`
   hook fires, or on the next resize, switch the dashboard client to `ignore-size` if another client is present. This
   lets the laptop terminal own the size by default. It closes the flip-flop left open in `terminal-passthrough`
   recommendation 3.
5. **Optional Omarchy extras** (user config, not repo code). These help when you open sessions from the laptop, not
   from the dashboard:
   - a menu entry in `~/.config/omarchy/extensions/omarchy-menu.jsonc` that lists `ssh devbox tmux -L chq ls` and
     attaches the chosen session;
   - or a Hyprland binding, e.g. Super+Shift+C, that runs the same picker in `omarchy launch tui`.

Order: 1 and 2 (copyable commands work everywhere), then 3 (one click), then 4. Item 5 is optional.

## Risks

| Risk                                                                                                            | Severity            | Mitigation                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A malicious page fires `chq://` links                                                                           | Medium              | The handler only attaches to allowlisted machines and validated tmux targets; it never runs a command from the link. Chrome prompts per origin; tick "Always allow" only for the claudeHQ origin |
| Argument injection through link values into `ssh`/`tmux` (`omarchy-launch-or-focus` `eval`s its command string) | High if unvalidated | Strict regexes before any launch; reject leading `-`; fixed argument order; `=` prefix on tmux targets                                                                                           |
| Laptop terminal and dashboard fight over window size                                                            | Medium              | Recommendation 4; Fit button; warning in the panel                                                                                                                                               |
| Two people typing in one session interleave keystrokes                                                          | Low                 | Inherent to shared terminals; show attached client count in the panel                                                                                                                            |
| ssh target differs per viewer (alias, Tailscale name, user)                                                     | Low                 | Per-browser override in the panel; `~/.config/chq/hosts` in the handler                                                                                                                          |
| Session name guessed wrong (`chq-<id8>` collision suffix)                                                       | Low                 | Recommendation 1 reports the real target; until then the panel labels the command "likely"                                                                                                       |
| `claude attach` over ssh for bg sessions behaves differently from local                                         | Low                 | Test before enabling the bg variant of the button                                                                                                                                                |

## Sources

- [tmux(1)](https://man7.org/linux/man-pages/man1/tmux.1.html): `window-size latest`, `attach -f ignore-size`, `-r`, `-d`
- [Claude Code deep links](https://code.claude.com/docs/en/deep-links): `claude-cli://open` parameters and limits
- [Claude Desktop ssh links](https://code.claude.com/docs/en/desktop#open-an-ssh-session-from-a-link): safe-handler pattern (confirm, allowlist, no commands)
- [Chromium external_protocol_handler.cc](https://chromium.googlesource.com/chromium/src/+/main/chrome/browser/external_protocol/external_protocol_handler.cc), [external_protocol_dialog.cc](https://chromium.googlesource.com/chromium/src/+/HEAD/chrome/browser/ui/views/external_protocol_dialog.cc): gesture requirement, "Always allow" checkbox conditions
- [AutoLaunchProtocolsFromOrigins policy](https://chromeenterprise.google/policies/auto-launch-protocols-from-origins/): prompt-free launch from listed origins
- [ms-officecmd RCE](https://positive.security/blog/ms-officecmd-rce), [CVE-2019-9794](https://nvd.nist.gov/vuln/detail/CVE-2019-9794): argument injection through URL handlers
- Omarchy: `/usr/share/omarchy/bin/omarchy-launch-tui`, `omarchy-launch-or-focus-tui`, `omarchy-launch-or-focus` (read 2026-12-13)
- Codebase: `agent/src/{tmux.ts,tmux-attach.ts,daemon.ts,rehost.ts}`, `shared/src/protocol.ts`, `hub/src/dal.ts`, `dashboard/app/pages/sessions/[id].vue`, `deploy/tmux/chq.conf`

## Appendix

### A. Not verified

- `claude attach <id>` over `ssh -t` for bg sessions.
- Chrome's exact prompt wording on this machine, and whether "Always allow" persists across Chrome updates.
- `omarchy launch or focus` matching a foot window by `--app-id`. foot sets the Wayland app-id, which Hyprland reports
  as `class`, so this should work, but it was not run.
- Behaviour when the session's tmux name has the collision suffix.

### B. Handler sketch (`chq-open`)

```bash
#!/usr/bin/env bash
# chq://attach?machine=devbox&kind=tmux&socket=chq&target=chq-661b0f36
# chq://attach?machine=devbox&kind=bg&id=<uuid>
set -euo pipefail
url="${1:-}"
[[ "$url" == chq://attach\?* ]] || exit 2
declare -A q=()
IFS='&' read -ra kv <<<"${url#chq://attach?}"
for p in "${kv[@]}"; do q["${p%%=*}"]="${p#*=}"; done   # no percent-decoding: valid values never need it

ok() { [[ "$1" =~ $2 && "$1" != -* ]]; }
fail() { notify-send "claudeHQ" "$1"; exit 1; }
ok "${q[machine]:-}" '^[A-Za-z0-9._-]{1,64}$' || fail "bad machine"
host=$(awk -F= -v m="${q[machine]}" '$1==m{print $2}' ~/.config/chq/hosts 2>/dev/null)
ok "${host:-}" '^[A-Za-z0-9._@-]{1,128}$' || fail "unknown machine ${q[machine]}: add it to ~/.config/chq/hosts"

case "${q[kind]:-}" in
  tmux)
    ok "${q[socket]:-}" '^(chq|default)$' || fail "bad socket"
    ok "${q[target]:-}" '^(chq-[0-9a-f]{8}(-[0-9a-f]{4})?|%[0-9]+)$' || fail "bad target"
    sock=(); [[ "${q[socket]}" == chq ]] && sock=(-L chq)
    cmd=(ssh -t "$host" tmux "${sock[@]}" attach -t "=${q[target]}")
    appid="chq.${q[target]#%}" ;;
  bg)
    ok "${q[id]:-}" '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' || fail "bad id"
    cmd=(ssh -t "$host" claude attach "${q[id]}")
    appid="chq.${q[id]:0:8}" ;;
  *) fail "bad kind" ;;
esac

if command -v omarchy-launch-or-focus-tui >/dev/null; then
  exec omarchy-launch-or-focus-tui --app-id="$appid" "${cmd[@]}"   # every value above is validated to a shell-safe set
else
  exec setsid xdg-terminal-exec --app-id="$appid" -e "${cmd[@]}"
fi
```

`chq-open.desktop`:

```ini
[Desktop Entry]
Name=claudeHQ terminal attach
Exec=/home/<user>/.local/bin/chq-open %u
Type=Application
NoDisplay=true
MimeType=x-scheme-handler/chq;
```
