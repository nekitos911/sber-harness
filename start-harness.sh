#!/bin/sh
# Harness in its own window (Linux and macOS: a terminal, or the menu entry / app that `npm run shortcut` makes).
# Needs Node.js >= 22.12. The first run installs and builds the application.
CDPATH='' cd "$(dirname "$0")" || exit 1

# no terminal (a desktop entry, Finder): what would be printed goes to a log instead of nowhere
LOG="${TMPDIR:-/tmp}/sber-harness-desktop.log"
[ -t 1 ] || [ -t 2 ] || exec >"$LOG" 2>&1

fail() {
  echo "$1" >&2
  # without a terminal nobody reads stderr: say it where the user looks
  if ! [ -t 2 ]; then
    if command -v osascript >/dev/null 2>&1; then
      osascript -e 'on run argv' -e 'display alert "sber-harness" message (item 1 of argv)' -e 'end run' "$1 Журнал: $LOG" >/dev/null 2>&1
    elif command -v notify-send >/dev/null 2>&1; then
      notify-send "sber-harness" "$1 Журнал: $LOG"
    fi
  fi
  exit 1
}

node_ok() { node -e 'const [major,minor]=process.versions.node.split(".").map(Number);process.exit(major>22 || major===22 && minor>=12 ? 0 : 1)' >/dev/null 2>&1; }
if ! node_ok; then
  # a desktop entry or Finder starts with a bare PATH: try the login shell's PATH, then where Homebrew, Volta, asdf,
  # fnm and nvm keep node (nvm is loaded by an interactive shell only, so its folders are named here)
  base=$PATH
  login=$("${SHELL:-/bin/sh}" -lc 'printf %s "$PATH"' </dev/null 2>/dev/null)
  for dir in "$login" /opt/homebrew/bin /usr/local/bin "$HOME/.volta/bin" "$HOME/.asdf/shims" \
    "$HOME/.local/share/fnm/aliases/default/bin" "${NVM_DIR:-$HOME/.nvm}"/versions/node/*/bin; do
    [ -n "$dir" ] || continue
    PATH="$dir:$base"
    node_ok && break
    PATH=$base
  done
  export PATH
  node_ok || fail "Для запуска нужен Node.js 22.12 или новее. https://nodejs.org"
fi

exec node scripts/desktop.js --ui "$@"
