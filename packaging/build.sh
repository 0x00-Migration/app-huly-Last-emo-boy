#!/usr/bin/env bash
# Assemble a distributable Dopame app from the upstream Huly release.
set -euo pipefail
cd "$(dirname "$0")/.."
if [[ $# == 0 ]]; then
  stage=$(mktemp -d "${TMPDIR:-/tmp}/huly-package.XXXXXXXX")
  trap 'rm -rf "$stage"' EXIT
  bash packaging/huly.sh "$stage"
  bash packaging/data.sh "$stage"
elif [[ $# == 2 && $1 == --from-stage && -d $2 ]]; then
  stage=$2
  python3 packaging/huly-branding.py "$stage/huly/services/front/dist"
else
  echo "Usage: packaging/build.sh [--from-stage DIRECTORY]" >&2
  exit 2
fi
node packaging/data-adapter.mjs "$stage"
node packaging/fulltext-offset.mjs "$stage"
node packaging/build-archive.mjs "$stage"
node packaging/build-web.mjs "$stage"
acdev check --platform linux
acdev build
native=.acde/web/huly-native
revision=$(cat "$native/revision")
test -s "$native/$revision.tgz"
test -s .acde/backend/server.js
