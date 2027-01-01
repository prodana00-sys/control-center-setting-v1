// @jinsb
// NOT TESTED ON A DEVICE. Private class names are [VERIFY IN DUMP].
// Bridge: structs are flat arrays (CGRect = [x, y, w, h]); objects are references.

const ROOTS = [
  "CCUIContentModuleContentContainerView", // [VERIFY IN DUMP] module container
  "CCUIContinuousSliderView",              // [VERIFY IN DUMP] brightness / volume
  "CCUIButtonModuleView",                  // [VERIFY IN DUMP] flashlight etc.
  "FCUIActivityControl",                   // [VERIFY IN DUMP] focus capsule
];
const HOOK_CLASS = ROOTS[0];
const DARK_MATERIALS = [16, 17, 18]; // UIBlurEffectStyle: ultraThin/thin/material dark

const undo = new Map();    // object hash + setter -> original value
const blurs = new Map();   // module hash -> blur view added by us
const logged = {};
const lastLayout = {};
let on = true;

const active = () => on && pref("enabled");
function once(key, text) {
  if (pref("debug") && !logged[key]) { logged[key] = true; log(text); }
}
function safe(fn, fallback, tag) {
  try { const v = fn(); return v === undefined ? fallback : v; }
  catch (e) { if (tag) once("err:" + tag, tag + ": " + e); return fallback; }
}
function className(o) {
  if (!o) return "-";
  const m = String(safe(() => o.description(), "")).match(/^<\s*([\w.]+)/);
  return m ? m[1] : "?";
}
const isA = (o, name) => !!(o && cls(name) && safe(() => o.isKindOfClass_(cls(name)), false));

// Set a value and remember the original, so that everything can be rolled back.
function change(obj, getter, setter, value) {
  safe(() => {
    const key = obj.hash() + ":" + setter;
    if (!undo.has(key)) undo.set(key, { obj, setter, value: obj[getter]() });
    obj[setter](value);
  }, null, setter);
}

function rollback() {
  Array.from(undo.values()).reverse().forEach((u) => safe(() => u.obj[u.setter](u.value), null, "restore " + u.setter));
  undo.clear();
  blurs.forEach((b) => safe(() => b.removeFromSuperview(), null, "remove blur"));
  blurs.clear();
}

// Walk the layer tree: it includes the layers of all subviews, plus masks.
function walk(layer, depth, out, seen) {
  if (!layer || depth > 12 || out.length > 250) return;
  const id = safe(() => layer.hash(), null);
  if (id === null || seen.has(id)) return;
  seen.add(id);
  const owner = safe(() => layer.delegate(), null);
  const view = isA(owner, "UIView") ? owner : null;
  const b = safe(() => layer.bounds(), [0, 0, 0, 0]);
  const mask = safe(() => layer.mask(), null);
  out.push({ layer, view, mask, depth, w: b[2], h: b[3],
             name: className(view || layer), layerName: className(layer) });
  (safe(() => layer.sublayers(), []) || []).forEach((l) => walk(l, depth + 1, out, seen));
  if (mask) walk(mask, depth + 1, out, seen);
}

function kindOf(w, h, nodes) {
  if (h / w >= 1.6 || nodes.some((n) => /Slider/i.test(n.name))) return "slider";
  if (w / h >= 1.6 && h <= 100) return "capsule";
  if (Math.max(w, h) <= 100) return "button";
  return "large";
}

const PREF_FOR = { button: "radius", capsule: "capsuleRadius", slider: "sliderRadius", large: "largeRadius" };

function radiusFor(kind, w, h) {
  const pct = Math.min(100, Math.max(0, Number(pref(PREF_FOR[kind])) || 0));
  return { pct, r: Math.min(w, h) / 2 * pct / 100 };
}

function roundNode(n, r, pct) {
  const curve = pref("continuous") && pct < 99 ? "continuous" : "circular";
  change(n.layer, "cornerCurve", "setCornerCurve_", curve);
  change(n.layer, "cornerRadius", "setCornerRadius_", r);
  if (pref("clip")) change(n.layer, "masksToBounds", "setMasksToBounds_", true);

  // Liquid Glass takes its shape from cornerConfiguration (public, iOS 26+).
  if (n.view && pref("glass")) {
    const R = cls("UICornerRadius"), C = cls("UICornerConfiguration");
    if (R && C) safe(() => change(n.view, "cornerConfiguration", "setCornerConfiguration_",
      C.configurationWithUniformRadius_(R.fixedRadius_(r))), null, "glass shape");
  }
  // Optional and riskier: drop a mask that keeps the old shape.
  if (n.mask && pref("masks")) change(n.layer, "mask", "setMask_", null);
}

function blurEffect() {
  const i = Math.min(2, Math.max(0, Math.round(Number(pref("material")) || 0)));
  return cls("UIBlurEffect").effectWithStyle_(DARK_MATERIALS[i]);
}

// A glass view may be removed from sight only if it holds no content.
function hasContent(view, depth) {
  return (safe(() => view.subviews(), []) || []).some((s) =>
    /Label|ImageView|Button|Control|Slider|Package/i.test(className(s)) ||
    (depth < 5 && hasContent(s, depth + 1)));
}

function classicBlur(root, bg, r, pct) {
  if (!cls("UIBlurEffect") || !cls("UIVisualEffectView")) { once("noblur", "blur classes NOT found"); return; }
  let replaced = false;
  const other = [];
  bg.forEach((n) => {
    if (!n.view) return;
    if (isA(n.view, "UIVisualEffectView")) {
      const effect = safe(() => n.view.effect(), null);
      if (isA(effect, "UIGlassEffect")) change(n.view, "effect", "setEffect_", blurEffect());
      if (effect) replaced = true;
    } else if (/Glass/i.test(n.name) && !hasContent(n.view, 0)) {
      other.push(n);
    }
  });
  // Private glass view, not a UIVisualEffectView: hide it and add our own blur.
  if (replaced || !other.length) return;
  const key = root.hash();
  if (!blurs.has(key)) {
    safe(() => {
      const blur = cls("UIVisualEffectView").alloc().initWithEffect_(blurEffect()); // [VERIFY] alloc via bridge
      blur.setUserInteractionEnabled_(false);
      root.insertSubview_atIndex_(blur, 0);
      blurs.set(key, blur);
    }, null, "add blur");
  }
  const blur = blurs.get(key);
  if (!blur) return; // never hide the background without a replacement
  blur.setFrame_(root.bounds());
  blur.layer().setCornerRadius_(r);
  blur.layer().setCornerCurve_(pref("continuous") && pct < 99 ? "continuous" : "circular");
  blur.setClipsToBounds_(true);
  other.forEach((n) => change(n.view, "isHidden", "setHidden_", true));
}

function dump(kind, w, h, nodes, isBg) {
  const key = "dump:" + kind + ":" + Math.round(w) + "x" + Math.round(h);
  if (!pref("debug") || logged[key]) return;
  logged[key] = true;
  log(`--- ${kind} ${w}x${h}, ${nodes.length} layers ---`);
  nodes.slice(0, 80).forEach((n) => {
    const effect = isA(n.view, "UIVisualEffectView") ? " effect=" + className(safe(() => n.view.effect(), null)) : "";
    log(`${"· ".repeat(n.depth)}${n.name}/${n.layerName} ${Math.round(n.w)}x${Math.round(n.h)}` +
        ` r=${safe(() => n.layer.cornerRadius(), "?")}` +
        (n.mask ? " mask=" + className(n.mask) : "") + effect + (isBg(n) ? " [BG]" : ""));
  });
}

function apply(root, seen) {
  const b = safe(() => root.bounds(), null);
  if (!b) return;
  const w = b[2], h = b[3];
  if (!(w > 1 && h > 1) || (w > 200 && h > 300)) return; // expanded module: skip
  const nodes = [];
  walk(root.layer(), 0, nodes, seen);
  if (!nodes.length) return;

  const kind = kindOf(w, h, nodes);
  const { pct, r } = radiusFor(kind, w, h);
  // Background = about the size of the module. Glyphs and slider fill stay as they are.
  const isBg = (n) => n.w >= w * 0.85 && n.h >= h * 0.85 && n.w <= w * 1.15 && n.h <= h * 1.15;
  const bg = nodes.filter(isBg);
  dump(kind, w, h, nodes, isBg);

  bg.forEach((n) => roundNode(n, r, pct));
  // Round buttons inside bigger modules (connectivity, focus).
  nodes.filter((n) => !isBg(n) && n.view && /Button|Toggle/i.test(n.name) &&
      n.w >= 30 && n.w <= 100 && Math.abs(n.w - n.h) < 4)
    .forEach((n) => roundNode(n, radiusFor("button", n.w, n.h).r, radiusFor("button", n.w, n.h).pct));

  if (pref("ios18Blur")) classicBlur(root, bg, r, pct);
}

function applyAll() {
  if (!active()) return;
  const seen = new Set();
  ROOTS.forEach((name) => {
    if (!cls(name)) { once(name, name + ": class NOT found"); return; }
    const list = views(name) || [];
    if (list.length) once(name, name + ": " + list.length + " view(s)");
    list.forEach((v) => safe(() => apply(v, seen), null, "apply " + name));
  });
}

// Reapply right after layout: at once if the size changed, else at most every 200 ms.
if (pref("hook") && cls(HOOK_CLASS)) {
  hook(HOOK_CLASS, "layoutSubviews", (self, orig) => {
    orig(); // [VERIFY] first test of the hook: layout must stay normal
    if (!active()) return;
    safe(() => {
      const key = self.hash(), size = String(self.bounds()), now = Date.now();
      const last = lastLayout[key];
      if (last && last.size === size && now - last.time < 200) return;
      lastLayout[key] = { size, time: now };
      apply(self, new Set());
    }, null, "hook");
  });
}

function refresh() {
  rollback();
  Object.keys(logged).forEach((k) => delete logged[k]);
  applyAll();
}

every(0.5, applyAll);
onPrefs(refresh);
onSwitch((value) => { on = value; refresh(); });
