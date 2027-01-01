#!/usr/bin/env python3
"""packages/*/ -> public/repo.json, using jinsb's own tools/make_source.py.

  python3 build.py --check
  python3 build.py --jinsb /path/to/jinsb
"""
import argparse, hashlib, json, re, shutil, subprocess, sys, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent
KINDS = {"switch", "slider", "text", "choice", "note"}


def fail(msg):
    sys.exit("build.py: " + msg)


def check(folder):
    meta_file, script = folder / "package.json", folder / "tweak.js"
    if not meta_file.is_file() or not script.is_file():
        fail(f"{folder.name}: package.json and tweak.js are required")
    meta = json.loads(meta_file.read_text(encoding="utf-8"))
    # required
    for key in ("id", "name", "version"):
        if not meta.get(key):
            fail(f"{folder.name}: missing '{key}'")
    # optional: author, description, section, only, prefs
    if not re.fullmatch(r"[A-Za-z0-9._-]+", meta["id"]):
        fail(f"{folder.name}: bad id")
    if meta.get("only") not in (None, "duo", "bar"):
        fail(f"{folder.name}: 'only' must be duo or bar")
    for row in meta.get("prefs", []):
        if row.get("kind") not in KINDS:
            fail(f"{folder.name}: unknown pref kind {row.get('kind')}")
    return meta


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--jinsb", help="clone of github.com/34306/jinsb")
    ap.add_argument("--check", action="store_true")
    args = ap.parse_args()

    folders = sorted(p for p in (ROOT / "packages").iterdir() if p.is_dir())
    ids = [check(f)["id"] for f in folders]
    if not ids or len(ids) != len(set(ids)):
        fail("no packages, or duplicate id")
    if args.check:
        print("OK:", ", ".join(ids))
        return
    if not args.jinsb:
        fail("--jinsb is required to build")
    builder = Path(args.jinsb).resolve() / "tools" / "make_source.py"
    out = ROOT / "public"
    shutil.rmtree(out, ignore_errors=True)
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp)
        shutil.copy(ROOT / "source.json", src)
        if (ROOT / "icon.png").is_file():
            shutil.copy(ROOT / "icon.png", src)
        for f in folders:
            shutil.copytree(f, src / "tweaks" / f.name)
        subprocess.run([sys.executable, str(builder), str(src), "-o", str(out)], check=True)

    # verify the result: keys seen in a live jinsb repo.json
    index = json.loads((out / "repo.json").read_text(encoding="utf-8"))
    for p in index["packages"]:
        data = (out / p["file"]).read_bytes()
        if hashlib.sha256(data).hexdigest() != p["sha256"]:
            fail(f"{p['id']}: sha256 mismatch")
    print(f"public/repo.json: {len(index['packages'])} package(s)")


if __name__ == "__main__":
    main()
