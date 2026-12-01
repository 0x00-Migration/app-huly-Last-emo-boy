#!/bin/sh
set -eu
test "$(uname -m)" = x86_64
pacman -Q acdes | grep -Fx "acdes 0.0.11-1"
pacman -Q dopame | grep -Fx "dopame 0.0.10-1"
test -s /mnt/acdev/package/backend/server.js
test ! -e /usr/share/acde/packages/huly
cp -r /mnt/acdev/package /usr/share/acde/packages/huly
chmod 755 /usr/share/acde/packages/huly
profile=/home/tester/.local/share/acde/storage/app-huly/huly-services
runuser -u tester -- mkdir -p -m 700 "$profile"
install -o tester -g tester -m 600 /mnt/acdev/site.json "$profile/site.json"
curl -fsS --max-time 10 "http://10.77.0.3:9200/_cluster/health?wait_for_status=yellow" >/dev/null
timeout 10 bash -c "exec 3<>/dev/tcp/10.77.0.2/19092"
