#!/bin/sh
set -eu

password="${CRANE_TEST_PASSWORD:-crane}"
printf '%s\n%s\n' "$password" "$password" | smbpasswd -a -s crane >/dev/null

exec smbd --foreground --no-process-group --debug-stdout
