#!/usr/bin/env bash
# Stage the official Huly programs as native Linux programs, not as a Docker deployment.
set -euo pipefail
: "${1:?usage: packaging/huly.sh STAGE}"
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$1"
stage=$(cd "$1" && pwd)
if [[ -e "$stage/huly" ]]; then echo "Refusing to overwrite $stage/huly" >&2; exit 1; fi
tmp=$(mktemp -d "$stage/.huly.XXXXXXXX")
trap 'rm -rf "$tmp"' EXIT
root=$tmp/huly
mkdir -p "$root/bin" "$root/licenses"
cp "$here/huly-images.json" "$root/provenance.json"
cp "$here/huly-EPL-2.0.txt" "$root/licenses/LICENSE-huly"
cp "$here/huly-NOTICES" "$root/licenses/NOTICE"
images=$tmp/images
python3 - "$here/huly-images.json" > "$images" <<'PY'
import json, sys
for name, img in json.load(open(sys.argv[1]))["images"].items():
    print(name, img["repository"] + "@" + img["digest"])
PY
# Reserve fd 3 for enumeration: docker -i is allowed to consume only its own stdin.
while read -r name image <&3; do
  echo "Staging official Huly component: $name" >&2
  run=(docker run --rm -i --network none --platform linux/amd64 --entrypoint sh "$image")
  mkdir -p "$root/services/$name"
  case "$name" in
    kvs|pulse)
      "${run[@]}" -c 'tar -C /usr/local/bin -cf - "$1"' sh "huly$name" | tar -xf - -C "$root/bin"
      continue ;;
  esac
  # Each service's image WORKDIR contains its actual entrypoint, production dependencies,
  # and (as appropriate) model.json, initialization scripts or the complete web client.
  # .map files describe the bundle for debuggers; the matching source is linked in NOTICE.
  "${run[@]}" -c 'test -s bundle.js && tar --exclude="*.map" -cf - .' | tar -xf - -C "$root/services/$name"
  if [[ "$name" == account ]]; then
    "${run[@]}" -c 'tar -C /usr/local -cf - bin/node LICENSE' | tar -xf - -C "$root"
    mv "$root/LICENSE" "$root/licenses/LICENSE-node"
  elif [[ "$name" == front ]]; then
    python3 "$here/huly-branding.py" "$root/services/front/dist"
  elif [[ "$name" == rekoni ]]; then
    # Rekoni uses independent programs to convert legacy Office documents and PDFs.
    "${run[@]}" -s < "$here/huly-rekoni.sh" | tar -xf - -C "$root"
  fi
done 3< "$images" < /dev/null
python3 - "$root" <<'PY'
import json, os, sys
from pathlib import Path
root = Path(sys.argv[1]); services = json.loads((root/'provenance.json').read_text())['images']
launch = {}
for name in services:
    cwd = 'huly/services/' + name
    native = name in ('kvs', 'pulse')
    command = 'huly/bin/huly' + name if native else ('huly/rekoni/start' if name == 'rekoni' else 'huly/bin/node')
    args = [] if native else (['--expose-gc', 'bundle.js'] if name == 'fulltext' else ['bundle.js'])
    program = root.parent / command
    if not program.is_file() or not os.access(program, os.X_OK):
        sys.exit(f"Missing executable for {name}: {program}")
    launch[name] = dict(command=command, args=args, cwd=cwd, env={'NODE_ENV': 'production'} if not native else {})
(root/'launch.json').write_text(json.dumps(launch, indent=2)+'\n')
PY
mv "$root" "$stage/huly"
