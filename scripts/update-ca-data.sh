#!/bin/bash

# Abort on the first failing command. The steps below are ordered and the later ones are
# destructive: update/delete treat the fcc_license_* tables as the complete set of active
# licences for the country being imported, so letting them run after a failed import would
# delete live data from ham_station, ham_address and ham_location.
set -eo pipefail

SCRIPT_DIR=$( cd -- "$( dirname -- "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )
APP_ROOT=$SCRIPT_DIR/..

cd $APP_ROOT

. "$SCRIPT_DIR/setup-node.sh"

trap 'dist/index.js write-log "Canadian download and update FAILED at line $LINENO" error || true' ERR

dist/index.js write-log 'Canadian download and update started'

# One source file, projected onto the same three staging tables the FCC import uses.
dist/index.js import-ca-hd
dist/index.js import-ca-en
dist/index.js import-ca-am

# Gate: refuse to touch ham_station and friends unless all three imports landed a
# plausible number of rows. Exits non-zero, and set -e stops the script here.
dist/index.js check-import-counts CA

# These steps read whichever country is in the staging tables, so they are the same
# commands the FCC run uses. Only the ones that need to know the country take an argument.
dist/index.js update-hash
dist/index.js import-fcc-update
dist/index.js import-fcc-new
dist/index.js import-fcc-new-addresses
dist/index.js delete-fcc-inactive CA
dist/index.js delete-fcc-inactive-addresses
dist/index.js delete-fcc-inactive-locations
dist/index.js set-po-box CA

dist/index.js truncate-table hd
dist/index.js truncate-table en
dist/index.js truncate-table am

dist/index.js revalidate-cache

dist/index.js write-log 'Canadian download and update completed'
