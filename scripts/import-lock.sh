# Sourced, not executed. Takes the shared import lock on fd 9 and holds it for the life of
# the calling script. Requires APP_ROOT to be set.
#
# Why: the US and Canadian runs truncate and rewrite the same three fcc_license_* staging
# tables, and the steps after an import treat those tables as the complete set of active
# licences. If a Canadian run started while an FCC run sat between its import and its
# deletes, the FCC deletes would see Canadian data. The country argument on
# delete-fcc-inactive does not help: the FCC run would correctly pass US, and correctly
# delete every US station, because by then no US licence is in the staging tables.
#
# The crons are staggered onto different days, so this should never be contended. It is
# here because the cost of being wrong is the whole US dataset, and a run that overruns its
# day — a slow import, a retried download, someone running it by hand — is the case nobody
# plans for.
#
# Unlike geocode.sh, the loser waits rather than skipping: a skipped weekly import means a
# week of stale data, where waiting only delays it. The kernel releases the lock when the
# caller exits, however it exits, so it cannot go stale.

IMPORT_LOCK_WAIT_SECONDS=${IMPORT_LOCK_WAIT_SECONDS:-3600}

if command -v flock >/dev/null 2>&1; then
  mkdir -p "$APP_ROOT/logs"
  IMPORT_LOCK_FILE="$APP_ROOT/logs/import.lock"

  exec 9>"$IMPORT_LOCK_FILE"

  # Try without blocking first, so the wait is only announced when it actually happens.
  if ! flock -n 9; then
    echo "Another import holds $IMPORT_LOCK_FILE, waiting up to ${IMPORT_LOCK_WAIT_SECONDS}s" >&2

    if ! flock -w "$IMPORT_LOCK_WAIT_SECONDS" 9; then
      echo "Gave up waiting for $IMPORT_LOCK_FILE after ${IMPORT_LOCK_WAIT_SECONDS}s" >&2
      exit 1
    fi

    echo "Import lock acquired after waiting" >&2
  fi
else
  # flock is util-linux: present on the Ubuntu server, absent on macOS.
  echo "flock unavailable, running without a concurrency guard" >&2
fi
