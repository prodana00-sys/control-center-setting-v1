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
const managed = new Map(); // effect view hash -> true, once we replaced its glass
const BLUR_KEYS = /:(setEffect_|setHidden_|setBackgroundColor_)$/;
const STATE = /Highlight|Selected|Selection|Active/i; // [VERIFY IN DUMP] pressed / on layers
let settingEffect = false;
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

// keepBlur: settings changed but ios18Blur stays on, so do not flash stock glass.
function rollback(keepBlur) {
  Array.from(undo.entries()).reverse().forEach(([key, u]) => {
    if (keepBlur && BLUR_KEYS.test(key)) return;
    safe(() => u.obj[u.setter](u.value), null, "restore " + u.setter);
    undo.delete(key);
  });
  if (keepBlur) return;
  blurs.forEach((b) => safe(() => b.removeFromSuperview(), null, "remove blur"));
  blurs.clear();
  managed.clear();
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

// Geometry only: a large module that merely contains a slider is not a slider.
function kindOf(w, h) {
  if (h / w >= 1.6 && w <= 100) return "slider";
  if (w / h >= 1.6 && h <= 100) return "capsule";
  if (Math.max(w, h) <= 100) return "button";
  return "large";
}

// Square large module with media views inside. Names are [VERIFY IN DUMP].
function isPlayer(w, h, nodes) {
  return w > 100 && w / h > 0.8 && w / h < 1.25 &&
    nodes.some((n) => /MRU|NowPlaying|Media|Transport|Artwork|Slider/i.test(n.name));
}

const PREF_FOR = { button: "radius", capsule: "capsuleRadius", slider: "verticalRadius", large: "largeRadius" };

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

// Replace glass with blur; an active (tinted) glass keeps its colour.
function swapGlass(view) {
  const key = view.hash();
  const effect = safe(() => view.effect(), null);
  const glass = isA(effect, "UIGlassEffect");
  const material = pref("material");
  if (!glass && !managed.has(key)) return false;
  if (glass) {
    const tint = safe(() => effect.tintColor(), null);
    const content = safe(() => view.contentView(), null);
    if (content && tint) change(content, "backgroundColor", "setBackgroundColor_", tint);
    else if (content) safe(() => {
      const old = undo.get(content.hash() + ":setBackgroundColor_");
      if (old) content.setBackgroundColor_(old.value);
    });
    const saved = undo.get(key + ":setEffect_");
    if (saved) saved.value = effect; // roll back to the newest stock effect
  }
  if (glass || managed.get(key) !== material) {
    settingEffect = true;
    change(view, "effect", "setEffect_", blurEffect());
    settingEffect = false;
    managed.set(key, material);
  }
  return true;
}

function classicBlur(root, nodes, bg, r, pct) {
  if (!cls("UIBlurEffect") || !cls("UIVisualEffectView")) { once("noblur", "blur classes NOT found"); return 0; }
  let count = 0;
  // Every glass effect view in the module, whatever its size.
  nodes.forEach((n) => {
    if (!n.view || STATE.test(n.name) || !isA(n.view, "UIVisualEffectView")) return;
    if (swapGlass(n.view)) { count++; once("blur:" + n.name, "blur: " + n.name); }
  });
  if (count) return count;

  // Private glass view: hide it, but only with our own blur in place.
  const other = bg.filter((n) => n.view && /Glass/i.test(n.name) && !STATE.test(n.name) && !hasContent(n.view, 0));
  if (!other.length) return 0;
  const key = root.hash();
  safe(() => {
    let blur = blurs.get(key);
    if (!blur) {
      blur = cls("UIVisualEffectView").alloc().initWithEffect_(blurEffect()); // [VERIFY]
      blur.setUserInteractionEnabled_(false);
      blurs.set(key, blur);
    }
    if (!blur.superview()) root.insertSubview_atIndex_(blur, 0); // iOS may have removed it
    blur.setEffect_(blurEffect());
    blur.setFrame_(root.bounds());
    blur.layer().setCornerRadius_(r);
    blur.layer().setCornerCurve_(pref("continuous") && pct < 99 ? "continuous" : "circular");
    blur.setClipsToBounds_(true);
    other.forEach((n) => { change(n.view, "isHidden", "setHidden_", true); once("hid:" + n.name, "hidden: " + n.name); });
    count = other.length;
  }, null, "add blur");
  return count;
}

// One line per module type; full class list only for problems.
function report(kind, w, h, nodes, bg, blurred, r) {
  const size = kind + " " + Math.round(w) + "x" + Math.round(h);
  const problem = !bg.length || (pref("ios18Blur") && !blurred);
  const names = problem ? " views: " + Array.from(new Set(nodes.filter((n) => n.view).map((n) => n.name))).join(",") : "";
  once("rep:" + size + ":" + problem,
       (problem ? "PROBLEM " : "ok ") + size + " r=" + Math.round(r) + " bg=" + bg.length + " blur=" + blurred + names);
}

function apply(root, seen) {
  const b = safe(() => root.bounds(), null);
  if (!b) return;
  const w = b[2], h = b[3];
  if (!(w > 1 && h > 1) || (w > 200 && h > 300)) return; // expanded module: skip
  const nodes = [];
  walk(root.layer(), 0, nodes, seen); // also marks nested roots as done
  if (!nodes.length) return;

  const kind = kindOf(w, h);
  const { pct, r } = radiusFor(kind, w, h);
  const isBg = (n) => n.w >= w * 0.85 && n.h >= h * 0.85 && n.w <= w * 1.15 && n.h <= h * 1.15;
  const bg = nodes.filter((n) => isBg(n) && !STATE.test(n.name));

  if (kind === "large" && isPlayer(w, h, nodes)) {
    once("player", "player: radius left stock, including inner circles");
  } else {
    bg.forEach((n) => roundNode(n, r, pct));
    // Pressed / selected layers: same shape only, never hidden or replaced.
    nodes.filter((n) => isBg(n) && STATE.test(n.name)).forEach((n) => roundNode(n, r, pct));
    nodes.filter((n) => !isBg(n) && n.view && /Button|Toggle/i.test(n.name) &&
        n.w >= 30 && n.w <= 100 && Math.abs(n.w - n.h) < 4)
      .forEach((n) => { const x = radiusFor("button", n.w, n.h); roundNode(n, x.r, x.pct); });
  }

  const blurred = pref("ios18Blur") ? classicBlur(root, nodes, bg, r, pct) : 0;
  report(kind, w, h, nodes, bg, blurred, r);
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

// Module that holds a view, so that a tap can reapply it at once.
function moduleOf(view) {
  let v = view;
  for (let i = 0; v && i < 10; i++) {
    if (isA(v, HOOK_CLASS)) return v;
    v = safe(() => v.superview(), null);
  }
  return view;
}

function reapply(view) {
  const go = () => { if (active()) safe(() => apply(moduleOf(view), new Set()), null, "reapply"); };
  after(0.01, go);
  after(0.35, go); // after the press animation
}

if (pref("hook")) {
  if (cls(HOOK_CLASS)) {
    hook(HOOK_CLASS, "layoutSubviews", (self, orig) => {
      orig(); // [VERIFY] layout must stay normal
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
  // iOS puts glass back on press / state change: swap it again immediately.
  if (cls("UIVisualEffectView")) {
    hook("UIVisualEffectView", "setEffect:", (self, orig, effect) => {
      orig(effect);
      if (settingEffect || !active() || !pref("ios18Blur")) return;
      safe(() => { if (managed.has(self.hash())) swapGlass(self); }, null, "setEffect hook");
    });
  }
  ROOTS.slice(1).forEach((name) => {
    ["setHighlighted:", "setSelected:"].forEach((sel) => {
      if (!safe(() => cls(name).instancesRespondToSelector_(sel), false)) return;
      hook(name, sel, (self, orig, value) => { orig(value); if (active()) reapply(self); });
    });
  });
}

function refresh() {
  rollback(active() && pref("ios18Blur"));
  Object.keys(logged).forEach((k) => delete logged[k]);
  applyAll();
}

every(0.5, applyAll);
onPrefs(refresh);
onSwitch((value) => { on = value; refresh(); });
