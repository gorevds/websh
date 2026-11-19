#!/bin/bash
# Deploy origin/main to a systemd installation of websh and PROVE it.
# Run as root on the websh host:
#     sudo scripts/deploy.sh             deploy
#     sudo scripts/deploy.sh rollback    back to the revision before the last deploy
#
# It deploys what is on origin/main - NOT the working tree. Push first;
# an unpushed commit restarts the old code and looks like a success.
# Layout (docs/deployment.md, "systemd"): checkout in $APP owned by user
# websh, state in /var/lib/websh, unit websh.service.
set -euo pipefail
APP=${WEBSH_APP_DIR:-/opt/websh}
STATE=${WEBSH_STATE_DIR:-/var/lib/websh}
UNIT=${WEBSH_UNIT:-websh}
PORT=${WEBSH_PORT:-8765}

[ "$(id -u)" = 0 ] || { echo "run as root (sudo)"; exit 2; }
cd "$APP"
# Hold the lock through restart and verification. Lock the directory itself
# so a second invocation cannot inspect or update the checkout mid-deploy.
exec 9<.
flock -n 9 || { echo "another deployment is running"; exit 1; }
repo() { sudo -u websh git "$@"; }
PREV=$(repo rev-parse --verify HEAD)
echo "previous: $PREV"

# Stage the old SHA before checkout. If interrupted after checkout, the
# next invocation recovers it by matching the intended target against HEAD.
# Both records are replaced by rename on the state directory's filesystem.
pending="$STATE/.deploy_pending"
previous="$STATE/.deploy_prev"
record() {
  local tmp
  tmp=$(mktemp "$STATE/.deploy-record.XXXXXXXX")
  if ! printf '%s\n' "$2" > "$tmp" || ! mv -fT -- "$tmp" "$1"; then
    rm -f -- "$tmp"
    return 1
  fi
}
recover_record() {
  local intended source
  if [ -f "$pending" ]; then
    read -r intended source < "$pending"
    if [ "$intended" = "$1" ]; then
      record "$previous" "$source"
    fi
    rm -f -- "$pending"
  fi
}
recover_record "$PREV"
if [ "${1:-}" = rollback ]; then
  TARGET=$(cat "$previous" 2>/dev/null || true)
  [ -n "$TARGET" ] || { echo "nothing to roll back to"; exit 1; }
  [[ "$TARGET" =~ ^([0-9a-f]{40}|[0-9a-f]{64})$ ]] || { echo "invalid rollback revision"; exit 1; }
  TARGET=$(repo rev-parse --verify "$TARGET^{commit}")
else
  repo fetch -q origin
  TARGET=$(repo rev-parse --verify 'refs/remotes/origin/main^{commit}')
  if [ "$PREV" != "$TARGET" ]; then
    record "$pending" "$TARGET $PREV"
  fi
fi
repo checkout -q -f -B main "$TARGET"
NOW=$(repo rev-parse --verify HEAD)
[ "$NOW" = "$TARGET" ] || { echo "checkout did not reach requested revision"; exit 1; }
recover_record "$NOW"
echo "now:      $NOW  $(repo log --format=%s -1 | cut -c1-60)"
[ "$NOW" = "$PREV" ] && echo "note:     same revision as before - did you push?"

# Keep the installed unit in step with the repo's; the drop-in directory
# (websh.service.d/) is left alone.
if ! diff -q "$APP/websh.service" "/etc/systemd/system/$UNIT.service" >/dev/null 2>&1; then
  cp "/etc/systemd/system/$UNIT.service" "$STATE/.$UNIT.service.prev" 2>/dev/null || true
  cp "$APP/websh.service" "/etc/systemd/system/$UNIT.service"
  systemctl daemon-reload
  echo "unit:     updated"
fi

SINCE=$(date '+%Y-%m-%d %H:%M:%S')
systemctl restart "$UNIT"

fail=0
up=
for i in $(seq 1 50); do
  if curl -fs --max-time 2 "http://127.0.0.1:$PORT/api/ping" >/dev/null; then up=1; break; fi
  sleep 0.2
done
[ -n "$up" ] && echo "ping:     ok" || { echo "ping:     NO ANSWER"; fail=1; }
[ "$(systemctl is-active "$UNIT")" = active ] && echo "service:  active" || { echo "service:  NOT ACTIVE"; fail=1; }
# What is being served is what is in the checkout.
if [ -n "$up" ]; then
  for f in websh.js index.html; do
    served=$(curl -fs --max-time 5 "http://127.0.0.1:$PORT/$([ $f = index.html ] || echo $f)" | sha256sum | cut -d' ' -f1)
    [ "$served" = "$(sha256sum < "$APP/$f" | cut -d' ' -f1)" ] || { echo "served:   $f DIFFERS from the checkout"; fail=1; }
  done
  [ $fail = 0 ] && echo "served:   matches the checkout"
fi
sleep 2
bad=$(journalctl -u "$UNIT" --since "$SINCE" --no-pager -o cat | grep -E '\[(WARN|ERROR)\]|Traceback' || true)
[ -z "$bad" ] && echo "log:      clean" || { echo "log:      problems since the restart:"; echo "$bad" | head -10; fail=1; }

if [ $fail = 0 ]; then echo "DEPLOYED $NOW"; else echo "DEPLOY HAS PROBLEMS - roll back with: sudo $0 rollback"; fi
exit $fail
