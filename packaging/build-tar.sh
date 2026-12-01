#!/usr/bin/env bash
# Build time only. The installed app still extracts this archive with its bundled JS reader.
set -euo pipefail
stage=${1:?expected staging directory}
archive=${2:?expected archive path}
epoch=${3:?expected source commit time}
if [[ $(uname -s) == Darwin ]]; then
  # bsdtar preserves symlinks; exclude macOS metadata from the Linux payload.
  flags=(--no-mac-metadata --no-xattrs --no-acls --no-fflags --uid 0 --gid 0 --uname root --gname root)
else
  # The reference release builder is GNU/Linux: stable order, ownership and mtimes.
  flags=(--sort=name --format=gnu --mtime="@$epoch" --owner=0 --group=0 --numeric-owner)
fi
export LC_ALL=C COPYFILE_DISABLE=1
tar "${flags[@]}" -C "$stage" -cf - huly data | gzip -1n > "$archive"
