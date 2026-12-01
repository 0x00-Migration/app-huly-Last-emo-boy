"""Render the shipped Tracker sprite in acdev 0.1.3. Usage: python3 tests/icons/native.py .acde [screenshot.png]

Requires acdev, Bun and Pillow on the test host. Creates an isolated, temporary test app.
"""
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from xml.etree import ElementTree as XML

from PIL import Image

ns = "{http://www.w3.org/2000/svg}"
XML.register_namespace("", ns[1:-1])
sprite = Path(sys.argv[1]).resolve() / "web/img/95eb77d73cbc8f0166923fd43fa93b84.svg"
symbols = XML.parse(sprite)
rule = (Path(__file__).resolve().parents[2] / "packaging/huly-icons.css").read_text()
ids = ("tracker", "scrum", "start", "stop")

with TemporaryDirectory(prefix="huly-icons-") as temp:
    at = Path(temp)
    app_id = "huly-sprite-proof"
    (at / "public").mkdir()
    shutil.copyfile(sprite, at / "public/icons.svg")
    (at / "package.json").write_text(json.dumps({"name": app_id, "private": True, "type": "module"}))
    (at / "acde.config.jsonc").write_text(json.dumps({"type": "app", "id": app_id, "label": "Huly sprite proof", "entry": "index.html"}))
    # Baseline embeds the original shapes at their symbol's own viewBox. No new icons or golden files.
    page = ['<style>body{margin:0;padding:32px;background:white;color:#19202e}section{height:48px;display:flex}'
            'span{display:grid;place-items:center;width:48px;height:48px;background:#e8eef4}'
            'svg{width:20px;height:20px}' + rule + '</style><body>']
    for row in ("unfixed", "fixed", "reference"):
        page.append("<section>")
        for name in ids:
            symbol = symbols.find(f".//{ns}symbol[@id='{name}']")
            box = f' viewBox="{symbol.attrib["viewBox"]}"' if row == "reference" else ""
            shape = "".join(XML.tostring(c, encoding="unicode") for c in symbol) if row == "reference" else f'<use href="/app/{app_id}/icons.svg#{name}"/>'
            cls = "plain" if row == "unfixed" else "svg-medium"
            page.append(f'<span><svg class="{cls}" fill="currentColor"{box}>{shape}</svg></span>')
        page.append("</section>")
    (at / "index.html").write_text("".join(page) + "</body>")
    (at / "sprite.e2e.mjs").write_text("""
import { test, expect } from 'acdev/test'
import { writeFileSync } from 'node:fs'
test('external Huly sprite viewports', async ({app}) => {
  await expect(app.locator('span')).toHaveCount(12)
  const bounds = await app.evaluate('({height:innerHeight, cells:[...document.querySelectorAll("span")].map(e=>{const r=e.getBoundingClientRect();return [r.x,r.y,r.width,r.height]})})')
  writeFileSync(BOUNDS, JSON.stringify(bounds))
  await app.screenshot({path: PNG})
})
""".replace("BOUNDS", json.dumps(str(at / "bounds.json"))).replace("PNG", json.dumps(str(at / "icons.png"))))
    subprocess.run(["acdev", "test", "sprite.e2e.mjs"], cwd=at, check=True)
    image = Image.open(at / "icons.png").convert("RGB")
    layout = json.loads((at / "bounds.json").read_text())
    frame = image.height - layout["height"]
    tiles = [image.crop((x, y + frame, x + w, y + h + frame)).tobytes() for x, y, w, h in layout["cells"]]
    for n, name in enumerate(ids):
        reference = tiles[n + 8]
        diff = sum(abs(a - b) for a, b in zip(tiles[n + 4], reference))
        before = sum(abs(a - b) for a, b in zip(tiles[n], reference))
        if diff > max(16, 0.02 * before):
            raise AssertionError(f"{name}: fixed pixel error {diff}; original {before}")
        print(f"{name}: native pixel error {before} → {diff}")
    if len(sys.argv) > 2:
        shutil.copyfile(at / "icons.png", sys.argv[2])
