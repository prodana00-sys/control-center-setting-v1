# CC Corners

Status: **untested on a device**. Private class names are [VERIFY IN DUMP].

- `packages/CCCorners/` : the jinsb tweak (package.json, tweak.js, optional icon.png)
- `build.py` : validates packages/, builds public/ with jinsb's make_source.py
- `theos/` : optional Logos skeleton (jailbreak only)
- `repo.example.json` : shape of the generated index

Setup: push to `main`, then Settings → Pages → Source: **GitHub Actions**.

jinsb source address: `https://<user>.github.io/<repo>/repo.json`

Change `com.example.cccorners` to your own id before the first release.
Bump `version` on every change, otherwise jinsb offers no update.
