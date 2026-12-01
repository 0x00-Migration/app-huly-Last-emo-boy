#!/bin/sh
# Run inside the pinned Debian Rekoni image; stdout is the tar stream.
set -eu
out=$(mktemp -d); trap 'rm -rf "$out"' EXIT
dir=$out/rekoni
mkdir -p "$dir/bin" "$dir/lib" "$dir/share" "$out/licenses/rekoni" "$dir/libexec"
for tool in antiword unrtf pdftotext; do
  path=$(command -v "$tool")
  cp "$path" "$dir/bin/$tool"
  ldd "$path" | awk '$2 == "=>" && $3 ~ /^\// { print $3 }' > "$out/linked"
  while read -r file; do
    soname=$(basename "$file")
    # Use the Linux host's glibc as one whole ABI; never combine two glibcs.
    case "$soname" in libc.so.6|libm.so.6|libpthread.so.0|librt.so.1|libdl.so.2) continue;; esac
    cp -L "$file" "$dir/lib/$soname"
  done < "$out/linked"
done
cp -a /usr/share/antiword /usr/share/unrtf "$dir/share/"
if [ -d /usr/share/poppler ]; then cp -a /usr/share/poppler "$dir/share/"; fi
mv "$dir/bin/unrtf" "$dir/libexec/unrtf"
cat > "$dir/bin/unrtf" <<'SH'
#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
exec "$here/libexec/unrtf" -P "$here/share/unrtf" "$@"
SH
cat > "$dir/start" <<'SH'
#!/bin/sh
set -eu
here=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
export PATH="$here/bin:$PATH" ANTIWORDHOME="$here/share/antiword" POPPLER_DATADIR="$here/share/poppler"
export LD_LIBRARY_PATH="$here/lib${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$here/../bin/node" "$@"
SH
chmod 755 "$dir/start" "$dir/bin/unrtf"
find -L /usr/share/doc -maxdepth 2 -name copyright -type f -exec sh -c '
  out=$1; shift; for f do label=$(basename "$(dirname "$f")"); cp -L "$f" "$out/$label"; done
' sh "$out/licenses/rekoni" {} +
cp -a /usr/share/common-licenses "$out/licenses/"
tar -C "$out" -cf - rekoni licenses
