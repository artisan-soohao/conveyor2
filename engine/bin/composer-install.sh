#!/usr/bin/env bash
# Conveyor slot setup for PHP projects: `composer install`, on Windows, macOS and Linux.
#
# Use it from workspace.slots.setup in .conveyor/config.yml:
#   setup:
#     - "bash {engine}/bin/composer-install.sh --no-optimize-autoloader"
# Run it from the folder that holds composer.json ("cd core && bash {engine}/...").
#
# --no-optimize-autoloader  install with a plain PSR-4 autoloader even when composer.json
#     sets config.optimize-autoloader: true. The optimized class map parses every file in
#     vendor/ (10+ minutes on a large Windows project); tests behave the same without it.
#     Composer has no flag to turn it off, so this runs against a copy of composer.json
#     with it set to false (COMPOSER=...). The copy and its lock are kept out of git
#     through .git/info/exclude, so a run can never commit them. Production builds are
#     unaffected: only slots use this.
# Anything else is passed to `composer install`.
#
# Composer is found as: $COMPOSER_BIN, then `composer` on PATH, then composer.phar in the
# usual install places (Composer-Setup on Windows, Homebrew, Herd).
set -euo pipefail

no_optimize=0
args=()
for a in "$@"; do
  case "$a" in
    --no-optimize-autoloader) no_optimize=1 ;;
    *) args+=("$a") ;;
  esac
done

[ -f composer.json ] || { echo "composer-install.sh: no composer.json in $(pwd)" >&2; exit 1; }

composer_cmd=()
if [ -n "${COMPOSER_BIN:-}" ]; then
  case "$COMPOSER_BIN" in *.phar) composer_cmd=(php "$COMPOSER_BIN") ;; *) composer_cmd=("$COMPOSER_BIN") ;; esac
elif command -v composer >/dev/null 2>&1; then
  composer_cmd=(composer)
else
  for phar in \
    "/c/ProgramData/ComposerSetup/bin/composer.phar" \
    "C:/ProgramData/ComposerSetup/bin/composer.phar" \
    "$HOME/Library/Application Support/Herd/bin/composer.phar" \
    "/opt/homebrew/bin/composer.phar" \
    "/usr/local/bin/composer.phar"; do
    if [ -f "$phar" ]; then composer_cmd=(php "$phar"); break; fi
  done
  # Windows: Herd and Composer-Setup also install composer.bat, which a script (unlike an
  # interactive Git Bash, where it is often an alias) only finds by its full name.
  if [ ${#composer_cmd[@]} -eq 0 ] && command -v composer.bat >/dev/null 2>&1; then composer_cmd=(composer.bat); fi
fi
[ ${#composer_cmd[@]} -gt 0 ] || { echo "composer-install.sh: composer not found; install it or set COMPOSER_BIN" >&2; exit 127; }

if [ "$no_optimize" = 1 ]; then
  exclude="$(git rev-parse --git-path info/exclude)"
  mkdir -p "$(dirname "$exclude")"
  grep -qxF '.conveyor-composer.*' "$exclude" 2>/dev/null || echo '.conveyor-composer.*' >> "$exclude"
  php -r '
    $c = json_decode(file_get_contents("composer.json"));   // objects, not arrays: keeps {} as {}
    if (!is_object($c)) { fwrite(STDERR, "composer.json is not valid JSON\n"); exit(1); }
    if (!isset($c->config) || !is_object($c->config)) $c->config = new stdClass();
    $c->config->{"optimize-autoloader"} = false;
    file_put_contents(".conveyor-composer.json", json_encode($c, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES));'
  [ -f composer.lock ] && cp composer.lock .conveyor-composer.lock
  export COMPOSER=.conveyor-composer.json
fi

exec "${composer_cmd[@]}" install --no-interaction --no-progress ${args[@]+"${args[@]}"}
