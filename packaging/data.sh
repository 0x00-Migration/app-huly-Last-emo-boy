#!/usr/bin/env bash
# Stage the native Linux x86_64 data services. No installation, downloads, or containers at launch.
set -euo pipefail
out=${1:?usage: packaging/data.sh STAGING_DIRECTORY}
mkdir -p "$out/data/"{postgres,minio,upstream}
out=$(cd "$out/data" && pwd)
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
fetch() { curl --fail --location --silent --show-error --retry 3 -o "$2" "$1"; }
pg=16.16.0
minio=RELEASE.2025-10-15T17-29-55Z
platform=ccefccd8d0361d3c8612d508071b777aa833826d
pkg=postgresql-$pg-x86_64-unknown-linux-gnu
fetch "https://github.com/theseus-rs/postgresql-binaries/releases/download/$pg/$pkg.tar.gz" "$tmp/postgres.tar.gz"
tar -xzf "$tmp/postgres.tar.gz" --strip-components=1 -C "$out/postgres"
git clone --quiet --depth 1 --branch "$minio" https://github.com/minio/minio.git "$tmp/minio"
(
  cd "$tmp/minio"
  flags=$(MINIO_RELEASE=RELEASE go run buildscripts/gen-ldflags.go '2025-10-15T17:29:55Z')
  CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -tags kqueue -trimpath -ldflags "$flags" -o "$out/minio/minio" .
  cp LICENSE "$out/minio/LICENSE"
  git archive --format=tar.gz --prefix=minio/ HEAD > "$out/minio/source.tar.gz"
)
base=https://raw.githubusercontent.com/hcengineering/platform/$platform
fetch "$base/foundations/communication/packages/cockroach/src/init.ts" "$out/upstream/init.ts"
fetch "$base/foundations/communication/packages/sdk-types/src/domain.ts" "$out/upstream/domain.ts"
fetch "$base/LICENSE" "$out/upstream/LICENSE"
node "$here/data-migrations.mjs" "$out/upstream/init.ts" "$out/upstream/domain.ts" > "$out/communication.sql"
