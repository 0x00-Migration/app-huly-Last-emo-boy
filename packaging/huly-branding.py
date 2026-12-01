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
replace_asset(dist / "huly-window.mjs", Path(__file__).with_name("huly-window.mjs").read_text())
additions = [
    '<style id="dopame-login-layer">.backd .panel-base{z-index:1}</style>',
    '<style id="dopame-icon-viewport">' + Path(__file__).with_name("huly-icons.css").read_text() + '</style>',
    '<script type="module" src="/huly-window.mjs"></script>',
]
if html.count("</head>") != 1:
    raise ValueError("Unrecognized Huly HTML entry")
for addition in additions:
    if addition not in html:
        html = html.replace("</head>", addition + "</head>")
if html != index.read_text():
    replace_asset(index, html)
