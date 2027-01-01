// @jinsb
// NOT TESTED ON A DEVICE. Private class names are [VERIFY IN DUMP].
// Bridge: structs are flat arrays (CGRect = [x, y, w, h]); objects are references.

const ROOTS = [
  "CCUIContentModuleContentContainerView", // [VERIFY IN DUMP] module container
  "CCUIContinuousSliderView",              // [VERIFY IN DUMP] brightness / volume
  "CCUIButtonModuleView",                  // [VERIFY IN DUMP] flashlight etc.
  "FCUIActivityControl",                   // [VERIFY IN DUMP] focus capsule
];
const DARK_MATERIALS = [16, 17, 18]; // UIBlurEffectStyle: ultraThin/thin/material dark

const undo = new Map();    // object hash + setter -> original value
const states = new Map();  // root hash -> { root, blur, hidden, player, last }
const managed = new Map(); // effect view hash -> material, once we replaced its glass
const watched = new Set(); // private glass classes that already have hooks
const BLUR_KEYS = /:(setEffect_|setHidden_|setBackgroundColor_)$/;
const STATE = /Highlight|Selected|Selection|Active/i; // [VERIFY IN DUMP] pressed / on layers
let busy = false; // true while we write, so that our own hooks ignore it
const logged = {};
let on = true;

// Same values as package.json, used when the bridge has nothing stored.
const DEFAULTS = { enabled: true, radius: 100, capsuleRadius: 100, verticalRadius: 45,
  largeRadius: 40, continuous: true, clip: true, glass: true, masks: false,
  ios18Blur: false, material: 1, hook: true, debug: true };
// A stored switch may come back as 0 / "0" / "false"; the string forms are truthy in JS.
function flag(key) {
  const v = pref(key);
  if (v === undefined || v === null) return DEFAULTS[key];
  return !(v === false || v === 0 || v === "0" || v === "false");
}
function num(key) {
  const v = pref(key), n = Number(v);
  return v === undefined || v === null || v === "" || !isFinite(n) ? DEFAULTS[key] : n;
}

const active = () => on && flag("enabled");
function once(key, text) {
  if (flag("debug") && !logged[key]) { logged[key] = true; log(text); }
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

function same(a, b) {
  if (a === b) return true;
  if (a === null || a === undefined || b === null || b === undefined) return a == b;
  if (typeof b === "number" || typeof b === "boolean") return Number(a) === Number(b);
  if (typeof b === "string") return String(a) === b;
  return !!safe(() => a.isEqual_(b), false);
}

// Set a value and remember the original, so that everything can be rolled back.
// Writing only real differences keeps layout hooks from feeding themselves.
function change(obj, getter, setter, value) {
  safe(() => {
    const current = obj[getter]();
    if (same(current, value)) return;
    const key = obj.hash() + ":" + setter;
    if (!undo.has(key)) undo.set(key, { obj, setter, value: current });
    obj[setter](value);
  }, null, setter);
}

function restore(obj, setter) {
  safe(() => {
    const key = obj.hash() + ":" + setter, u = undo.get(key);
    if (!u) return;
    u.obj[setter](u.value);
    undo.delete(key);
  }, null, "restore " + setter);
}

function removeBlur(st) {
  if (st.blur) safe(() => st.blur.removeFromSuperview(), null, "remove blur");
  st.blur = null;
}

// Give a module its stock background back.
function release(st) {
  removeBlur(st);
  st.hidden.forEach((v) => restore(v, "setHidden_"));
  st.hidden.clear();
  st.last = null;
}

// keepBlur: settings changed but ios18Blur stays on, so do not flash stock glass.
function rollback(keepBlur) {
  busy = true;
  try {
    Array.from(undo.entries()).reverse().forEach(([key, u]) => {
      if (keepBlur && BLUR_KEYS.test(key)) return;
      safe(() => u.obj[u.setter](u.value), null, "restore " + u.setter);
      undo.delete(key);
    });
    if (keepBlur) { states.forEach((st) => { st.last = null; }); return; }
    states.forEach(removeBlur);
    states.clear();
    managed.clear();
  } finally { busy = false; }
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
  const pct = Math.min(100, Math.max(0, num(PREF_FOR[kind])));
  return { pct, r: Math.min(w, h) / 2 * pct / 100 };
}

const curveFor = (pct) => (flag("continuous") && pct < 99 ? "continuous" : "circular");

function roundNode(n, r, pct) {
  change(n.layer, "cornerCurve", "setCornerCurve_", curveFor(pct));
  change(n.layer, "cornerRadius", "setCornerRadius_", r);
  if (flag("clip")) change(n.layer, "masksToBounds", "setMasksToBounds_", true);

  // Liquid Glass takes its shape from cornerConfiguration (public, iOS 26+).
  if (n.view && flag("glass")) {
    const R = cls("UICornerRadius"), C = cls("UICornerConfiguration");
    if (R && C) safe(() => change(n.view, "cornerConfiguration", "setCornerConfiguration_",
      C.configurationWithUniformRadius_(R.fixedRadius_(r))), null, "glass shape");
  }
  // Optional and riskier: drop a mask that keeps the old shape.
  if (n.mask && flag("masks")) change(n.layer, "mask", "setMask_", null);
}

function unround(n) {
  ["setCornerCurve_", "setCornerRadius_", "setMasksToBounds_", "setMask_"]
    .forEach((s) => restore(n.layer, s));
  if (n.view) restore(n.view, "setCornerConfiguration_");
}

const materialIndex = () => Math.min(2, Math.max(0, Math.round(num("material"))));
function blurEffect() {
  return cls("UIBlurEffect").effectWithStyle_(DARK_MATERIALS[materialIndex()]);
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
  const material = materialIndex();
  if (!glass && !managed.has(key)) return false;
  if (glass) {
    const tint = safe(() => effect.tintColor(), null);
    const content = safe(() => view.contentView(), null);
    if (content && tint) change(content, "backgroundColor", "setBackgroundColor_", tint);
    else if (content) restore(content, "setBackgroundColor_");
    const saved = undo.get(key + ":setEffect_");
    if (saved) saved.value = effect; // roll back to the newest stock effect
  }
  if (glass || managed.get(key) !== material) {
    change(view, "effect", "setEffect_", blurEffect());
    managed.set(key, material);
  }
  return true;
}

// Blur that iOS draws itself: we neither hide it nor put a second one on top.
function isMaterial(n) {
  if (!n.view) return false;
  if (isA(n.view, "MTMaterialView")) return true;
  return isA(n.view, "UIVisualEffectView") && !managed.has(n.view.hash()) &&
    isA(safe(() => n.view.effect(), null), "UIBlurEffect");
}

function placeBlur(st, radius, pct) {
  return safe(() => {
    if (!st.blur) {
      const blur = cls("UIVisualEffectView").alloc().initWithEffect_(blurEffect());
      blur.setUserInteractionEnabled_(false);
      blur.setAutoresizingMask_(18); // follow width and height during animations
      st.blur = blur;
      st.material = materialIndex();
    }
    if (!st.blur.superview()) st.root.insertSubview_atIndex_(st.blur, 0); // iOS may have removed it
    if (st.material !== materialIndex()) {
      st.blur.setEffect_(blurEffect());
      st.material = materialIndex();
    }
    st.blur.setFrame_(st.root.bounds());
    st.blur.layer().setCornerRadius_(radius);
    st.blur.layer().setCornerCurve_(curveFor(pct));
    st.blur.setClipsToBounds_(true);
    return true;
  }, false, "add blur");
}

// Returns how the module got its blur: "swap", "own", "native" or "" (none).
function classicBlur(st, nodes, bg, r, pct, player) {
  if (!cls("UIBlurEffect") || !cls("UIVisualEffectView")) { once("noblur", "blur classes NOT found"); return ""; }
  let swapped = 0, covered = 0; // covered: swapped views that fill the module
  // Every glass effect view in the module, whatever its size.
  nodes.forEach((n) => {
    if (!n.view || STATE.test(n.name) || !isA(n.view, "UIVisualEffectView")) return;
    if (!swapGlass(n.view)) return;
    swapped++;
    if (bg.includes(n)) covered++; // a small glass icon is not a background
    once("blur:" + n.name, "blur: " + n.name);
  });

  // Private glass views (_GlassGroupView and friends) have no effect to swap.
  const glass = bg.filter((n) => n.view && /Glass/i.test(n.name) && !STATE.test(n.name) &&
    !isA(n.view, "UIVisualEffectView") && !hasContent(n.view, 0));
  glass.forEach((n) => watch(n.name));

  const native = bg.some(isMaterial);
  // No glass yet is normal on the first frame: put our blur there before it arrives.
  const need = !covered && (glass.length > 0 || (!native && !player));
  let own = false;
  if (need) {
    // The player keeps its stock shape, so take the radius from its own layers.
    const stock = player ? Math.max(0, ...bg.map((n) => Number(safe(() => n.layer.cornerRadius(), 0)) || 0)) : 0;
    own = placeBlur(st, stock || r, pct);
  } else if (covered || !st.hidden.size) removeBlur(st);

  if (own || covered) glass.forEach((n) => { // never hide glass without a blur in place
    st.hidden.set(n.view.hash(), n.view);
    change(n.view, "isHidden", "setHidden_", true);
    once("hid:" + n.name, "hidden: " + n.name);
  });
  return own ? "own" : swapped ? "swap" : native ? "native" : "";
}

// One line per module type; full class list only for problems.
function report(kind, w, h, nodes, bg, blurred, r, player) {
  const size = kind + " " + Math.round(w) + "x" + Math.round(h);
  const problem = !bg.length || (flag("ios18Blur") && !blurred && !player);
  const names = problem ? " views: " + Array.from(new Set(nodes.filter((n) => n.view).map((n) => n.name))).join(",") : "";
  once("rep:" + size + ":" + blurred + ":" + problem,
       (problem ? "PROBLEM " : "ok ") + size + " r=" + Math.round(r) + " bg=" + bg.length +
       " blur=" + (blurred || "none") + names);
}

const isRoot = (v) => ROOTS.some((name) => isA(v, name));
function isExpanded(v) {
  const b = safe(() => v.bounds(), null);
  return !!b && b[2] > 200 && b[3] > 300;
}

// Outermost collapsed module that holds the view: one module, one blur.
function rootOf(view) {
  let v = view, found = null;
  for (let i = 0; v && i < 14; i++) {
    if (isRoot(v) && !isExpanded(v)) found = v;
    v = safe(() => v.superview(), null);
  }
  return found;
}

function stateFor(root) {
  const key = root.hash();
  let st = states.get(key);
  if (!st) states.set(key, st = { root, blur: null, hidden: new Map(), player: false, last: null });
  return st;
}

function apply(root, force) {
  if (busy || !active()) return;
  const b = safe(() => root.bounds(), null);
  if (!b) return;
  const w = b[2], h = b[3];
  if (!(w > 1 && h > 1)) return;
  const st = stateFor(root);
  if (isExpanded(root)) { // expanded module: stock look
    busy = true;
    try { release(st); } finally { busy = false; }
    return;
  }
  const size = w + "x" + h, now = Date.now();
  // Skip repeats only after a pass that finished the job.
  if (!force && st.last && st.last.size === size && st.last.ok && now - st.last.time < 200) return;

  busy = true;
  try {
    const seen = new Set(); // our own blur views are not part of the module
    states.forEach((s) => { if (s.blur) safe(() => seen.add(s.blur.layer().hash())); });
    const nodes = [];
    walk(root.layer(), 0, nodes, seen);
    if (!nodes.length) return;
    // A nested module that was handled on its own must not keep a second blur.
    nodes.forEach((n) => {
      const other = n.view && states.get(n.view.hash());
      if (other && other !== st) release(other);
    });

    const kind = kindOf(w, h);
    const { pct, r } = radiusFor(kind, w, h);
    const isBg = (n) => n.w >= w * 0.85 && n.h >= h * 0.85 && n.w <= w * 1.15 && n.h <= h * 1.15;
    const bg = nodes.filter((n) => isBg(n) && !STATE.test(n.name));

    // Media views may appear after the first pass; once a player, always a player.
    if (!st.player && kind === "large" && isPlayer(w, h, nodes)) {
      st.player = true;
      nodes.forEach(unround);
      release(st);
    }
    if (st.player) {
      once("player", "player: radius left stock, including inner circles");
    } else {
      bg.forEach((n) => roundNode(n, r, pct));
      // Pressed / selected layers: same shape only, never hidden or replaced.
      nodes.filter((n) => isBg(n) && STATE.test(n.name)).forEach((n) => roundNode(n, r, pct));
      nodes.filter((n) => !isBg(n) && n.view && /Button|Toggle/i.test(n.name) &&
          n.w >= 30 && n.w <= 100 && Math.abs(n.w - n.h) < 4)
        .forEach((n) => { const x = radiusFor("button", n.w, n.h); roundNode(n, x.r, x.pct); });
    }

    const blurred = flag("ios18Blur") ? classicBlur(st, nodes, bg, r, pct, st.player) : "";
    st.last = { size, time: now, ok: !flag("ios18Blur") || !!blurred };
    report(kind, w, h, nodes, bg, blurred, r, st.player);
  } finally { busy = false; }
}

function applyAll() {
  if (!active()) return;
  const roots = new Map();
  ROOTS.forEach((name) => {
    if (!cls(name)) { once(name, name + ": class NOT found"); return; }
    const list = views(name) || [];
    if (list.length) once(name, name + ": " + list.length + " view(s)");
    list.forEach((v) => safe(() => {
      const root = rootOf(v) || v;
      roots.set(root.hash(), root);
    }, null, "find " + name));
  });
  roots.forEach((v) => safe(() => apply(v, true), null, "apply"));
}

// Synchronous: runs in the same pass as the hooked call, before the frame is drawn.
function touch(view, force) {
  if (busy || !active() || !flag("hook")) return;
  safe(() => {
    if (isRoot(view) && isExpanded(view)) { apply(view, true); return; }
    const root = rootOf(view);
    if (root) apply(root, force);
  }, null, "hook");
}

// Hook a glass class the first time we meet it: Swift names change between builds.
function watch(name) {
  if (watched.has(name) || !cls(name)) return;
  watched.add(name);
  after(0, () => ["didMoveToWindow", "layoutSubviews"].forEach((sel) => safe(() => {
    hook(name, sel, (self, orig) => {
      orig();
      if (!safe(() => self.isHidden(), false)) touch(self, true);
    });
  }, null, "watch " + sel)));
}

function reapply(view) {
  touch(view, true);
  after(0.35, () => touch(view, true)); // after the press animation
}

// Hooks are always installed; the "hook" switch is read each time they fire.
function installHooks() {
  ROOTS.forEach((name) => {
    if (!cls(name)) return;
    ["didMoveToWindow", "layoutSubviews"].forEach((sel) => safe(() => {
      hook(name, sel, (self, orig) => { orig(); touch(self, false); });
    }, null, name + " " + sel));
    ["setHighlighted:", "setSelected:"].forEach((sel) => {
      if (!safe(() => cls(name).instancesRespondToSelector_(sel), false)) return;
      safe(() => hook(name, sel, (self, orig, value) => { orig(value); reapply(self); }), null, name + " " + sel);
    });
  });
  // iOS puts glass back on press / state change: swap it again immediately.
  if (!cls("UIVisualEffectView")) return;
  const onEffect = (self) => {
    if (busy || !active() || !flag("hook") || !flag("ios18Blur")) return;
    safe(() => {
      if (!isA(self, "UIVisualEffectView") || STATE.test(className(self))) return;
      if (managed.has(self.hash()) || isA(self.effect(), "UIGlassEffect")) touch(self, true);
    }, null, "effect hook");
  };
  safe(() => hook("UIVisualEffectView", "setEffect:", (self, orig, effect) => { orig(effect); onEffect(self); }), null, "setEffect:");
  safe(() => hook("UIVisualEffectView", "didMoveToWindow", (self, orig) => { orig(); onEffect(self); }), null, "effect window");
}

function logSettings() {
  log("settings: " + ["enabled", "hook", "ios18Blur", "material", "masks"]
    .map((k) => k + "=" + pref(k) + " (" + typeof pref(k) + ")").join(", "));
  if (!flag("enabled")) log("OFF: switch 'Enabled' is off, nothing will change");
  if (!flag("hook")) log("SLOW: 'Reapply on layout and tap' is off, blur will lag up to 0.5 s and drop on tap");
}

function refresh() {
  rollback(active() && flag("ios18Blur"));
  Object.keys(logged).forEach((k) => delete logged[k]);
  logSettings();
  applyAll();
}

logSettings();
installHooks();
applyAll(); // first pass now, not after the first timer tick
every(0.5, applyAll); // fallback only
onPrefs(refresh);
onSwitch((value) => { on = value; refresh(); });
