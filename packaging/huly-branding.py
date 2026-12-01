"""Adapt the original Huly client to the Dopame origin and native compositor."""
import json
import sys
from pathlib import Path

dist = Path(sys.argv[1])


def replace_asset(path, text):
    path.write_text(text)
    # express-static-gzip must not return the upstream version of a changed asset.
    for suffix in (".gz", ".br"):
        path.with_name(path.name + suffix).unlink(missing_ok=True)


brands = json.loads((dist / "branding.json").read_text())
brands["acde.local"] = brands["huly.local:8087"]
replace_asset(dist / "branding.json", json.dumps(brands, ensure_ascii=False, indent=2) + "\n")

# The native compositor otherwise paints the fixed wallpaper in front of the
# login panel and sends its clicks to the image. Huly's panel is already positioned.
index = dist / "index.html"
html = index.read_text()
style = '<style id="dopame-login-layer">.backd .panel-base{z-index:1}</style>'
if style not in html:
    if html.count("</head>") != 1:
        raise ValueError("Unrecognized Huly HTML entry")
    replace_asset(index, html.replace("</head>", style + "</head>"))
