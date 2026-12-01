"""Give acdev's application origin the upstream self-hosted Huly branding."""
import json
import sys
from pathlib import Path

path = Path(sys.argv[1]) / "branding.json"
brands = json.loads(path.read_text())
brands["acde.local"] = brands["huly.local:8087"]
path.write_text(json.dumps(brands, ensure_ascii=False, indent=2) + "\n")
# express-static-gzip must not serve a previous version of the branding file.
for suffix in (".gz", ".br"):
    path.with_name(path.name + suffix).unlink(missing_ok=True)
