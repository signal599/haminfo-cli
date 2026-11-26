#!/bin/bash

# Downloads the ISED Canadian amateur licence file. Counterpart to download-fcc-data.sh.
#
# set -e does the error handling: every command below is fatal, so there are no explicit
# $? checks. The sibling FCC script predates this and checks $? as well, which with set -e
# never runs.
set -eo pipefail

SCRIPT_DIR=$( cd -- "$( dirname -- "${BASH_SOURCE[0]}" )" &> /dev/null && pwd )
APP_ROOT=$SCRIPT_DIR/..

# The archive holds amateur_delim.txt plus two readme files. Zipping the November 2026
# files locally came to 2.3MB, so anything far below this floor is a truncated or error
# response rather than the real file, and must not reach the importers.
#
# This figure is a local estimate, not a measured download — see the plan §7.1. Tighten it
# once a real archive has been seen on the server. check-import-counts CA is the second
# line of defence if it is ever too loose.
MIN_ZIP_BYTES=1500000

cd $APP_ROOT/downloads

rm -f amateur_delim.zip amateur_delim.txt

# --fail turns an HTTP error page into a non-zero exit instead of a saved file. The host
# goes down occasionally, hence the retries; a longer outage fails the run cleanly and the
# next week picks up the current file.
curl --fail --location --show-error --retry 3 --retry-delay 30 \
  https://apc-cap.ic.gc.ca/datafiles/amateur_delim.zip --remote-name

zip_bytes=$(wc -c < amateur_delim.zip)
if [ "$zip_bytes" -lt "$MIN_ZIP_BYTES" ]; then
   echo "Downloaded amateur_delim.zip is only $zip_bytes bytes, expected at least $MIN_ZIP_BYTES"
   exit 1
fi

# Verify the archive is intact before extracting: a partial download can still unzip the
# early members and silently yield a short amateur_delim.txt.
unzip -tq amateur_delim.zip

unzip -o amateur_delim.zip amateur_delim.txt
