#!/bin/bash

# Weekly Canadian import, run by cron on a different day from download-and-update.sh.

set -eo pipefail

SCRIPT_DIR=$( cd -- "$( dirname -- "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )
APP_ROOT=$SCRIPT_DIR/..

# Hold the shared import lock for the whole run: this and the FCC run write the same
# staging tables. See import-lock.sh.
. "$SCRIPT_DIR/import-lock.sh"

cd $SCRIPT_DIR

./download-ca-data.sh
./update-ca-data.sh
