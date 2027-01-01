// @jinsb
// NOT TESTED ON A DEVICE. Every private class name below is [VERIFY IN DUMP]:
// these are names from older iOS versions, not confirmed for iOS 27.
const TARGETS = [
  "CCUIContentModuleContentContainerView", // [VERIFY IN DUMP] module container
  // "CCUIButtonModuleView",               // [VERIFY IN DUMP]
  // "CCUIContinuousSliderView",           // [VERIFY IN DUMP]
];

const saved = {};   // view hash -> original values
let on = true;
const logged = {};

function once(key, text) {
  if (pref("debug") && !logged[key]) { logged[key] = true; log(text); }
}

// [VERIFY] how the bridge returns CGRect: several shapes are accepted.
function sizeOf(r) {
  if (!r) return null;
  if (r.size) r = r.size;
  if (typeof r.width === "number") return [r.width, r.height];
  if (Array.isArray(r)) {
    if (r.length === 4) return [r[2], r[3]];
    if (r.length === 2) return Array.isArray(r[1]) ? r[1] : r;
  }
  return null;
}

function glassShape(view, radius) {
  // Public UIKit API since iOS 26; calling it through this bridge is [VERIFY].
  const R = cls("UICornerRadius"), C = cls("UICornerConfiguration");
  if (!R || !C) return;
  view.setCornerConfiguration_(C.configurationWithUniformRadius_(R.fixedRadius_(radius)));
}

function apply(view) {
  if (!view) return;
  const raw = view.bounds();
  once("bounds", "bounds raw: " + JSON.stringify(raw));
  const size = sizeOf(raw);
  if (!size) return;
  const w = size[0], h = size[1];
  if (!(w > 1 && h > 1)) return;
  if (w > 200 && h > 300) return; // heuristic: skip expanded (long-press) modules

  const layer = view.layer();
  if (!layer) return;
  const key = String(view.hash());
  if (!saved[key]) {
    saved[key] = {
      radius: layer.cornerRadius(),
      curve: layer.cornerCurve(),
      clip: view.clipsToBounds(),
      config: pref("glass") ? view.cornerConfiguration() : null,
    };
  }

  const square = Math.max(w, h) / Math.min(w, h) < 1.2;
  const pct = Math.min(100, Math.max(0, Number(pref(square ? "radius" : "largeRadius")) || 0));
  const radius = Math.min(w, h) / 2 * pct / 100;
  // A true circle needs the circular curve; continuous gives a squircle.
  const curve = pref("continuous") && pct < 99 ? "continuous" : "circular";

  layer.setCornerCurve_(curve);
  layer.setCornerRadius_(radius);
  view.setClipsToBounds_(pref("clip") ? true : saved[key].clip);
  if (pref("glass")) {
    try { glassShape(view, radius); } catch (e) { once("glass", "glass: " + e); }
  }
}

function restore(view) {
  const s = view && saved[String(view.hash())];
  if (!s) return;
  const layer = view.layer();
  layer.setCornerRadius_(s.radius);
  if (s.curve) layer.setCornerCurve_(s.curve);
  view.setClipsToBounds_(s.clip);
  if (s.config) view.setCornerConfiguration_(s.config);
}

function each(fn) {
  TARGETS.forEach((name) => {
    if (!cls(name)) { once(name, name + ": class NOT found"); return; }
    const list = views(name) || [];
    if (list.length) once(name, name + ": " + list.length + " view(s)");
    list.forEach((v) => {
      try { fn(v); } catch (e) { once("err", "error: " + e); }
    });
  });
}

const active = () => on && pref("enabled");
const refresh = () => each(active() ? apply : restore);

every(0.5, () => { if (active()) each(apply); });
onPrefs(() => { each(restore); refresh(); });
onSwitch((value) => { on = value; refresh(); });
