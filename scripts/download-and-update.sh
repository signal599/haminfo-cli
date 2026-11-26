#!/bin/bash

set -eo pipefail

SCRIPT_DIR=$( cd -- "$( dirname -- "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )
APP_ROOT=$SCRIPT_DIR/..

# Hold the shared import lock for the whole run: this and the Canadian run write the same
# staging tables. See import-lock.sh.
. "$SCRIPT_DIR/import-lock.sh"

cd $SCRIPT_DIR
./download-fcc-data.sh

res=$?
if test "$res" != "0"; then
   # Propagate the real status: a bare `exit` here would return the status of
   # the preceding `test`, which is 0, and hide the failure from cron.
   exit $res
fi

./update-fcc-data.sh
