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
const fast = new Map();      // view hash -> { st, size, checked }: skips repeat layouts
const ccWindows = new Set(); // windows that hold our modules, learned at run time
const selected = new Map();  // view hash + selector -> last value
const classes = new Map();   // cls() cache: isA runs for every layer
const MEDIA = /MRU|NowPlaying|MediaControl|Transport|Artwork/i; // [VERIFY IN DUMP]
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
function klass(name) {
  let c = classes.get(name);
  if (!c) { c = cls(name); if (c) classes.set(name, c); }
  return c;
}
const isA = (o, name) => {
  const c = o && klass(name);
  return !!c && !!safe(() => o.isKindOfClass_(c), false);
};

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
  st.sig = null;
  st.ok = false;
  st.probe = null;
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
    fast.clear();
    selected.clear();
    if (keepBlur) { states.forEach((st) => { st.sig = null; st.tries = 0; }); return; }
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
             name: className(view || layer) });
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

// A grey or dim colour painted as a flat fill would cover the blur. Only a clearly
// coloured, or solid white ("on"), fill is worth keeping.
function isAccent(color) {
  if (!color) return false;
  const text = String(safe(() => color.description(), ""));
  const m = text.match(/(SRGB|Gray)ColorSpace\s+([-\d.\s]+)/);
  if (!m) { once("color:" + text, "colour not parsed, dropped: " + text); return false; }
  const v = m[2].trim().split(/\s+/).map(Number);
  const alpha = v[v.length - 1], rgb = v.slice(0, -1);
  const low = Math.min(...rgb), high = Math.max(...rgb);
  return alpha > 0.3 && (high - low > 0.25 || (low > 0.8 && alpha > 0.8));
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
    if (content && isAccent(tint)) change(content, "backgroundColor", "setBackgroundColor_", tint);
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

// One rule for every collapsed module: one background layer in the chosen material.
// Stock backgrounds without content are hidden under our blur; one that holds
// content gets the same effect instead. Returns "own", "swap", "native" or "".
function classicBlur(st, nodes, bg, r, pct) {
  if (!klass("UIBlurEffect") || !klass("UIVisualEffectView")) { once("noblur", "blur classes NOT found"); return ""; }
  const full = new Set(bg), stock = new Map();
  let filled = 0, kept = false, material = false;
  nodes.forEach((n) => {
    const v = n.view;
    if (!v || STATE.test(n.name)) return;
    if (isA(v, "UIVisualEffectView")) {
      if (!full.has(n)) { swapGlass(v); return; } // inner glass: same material
      const key = v.hash(), effect = safe(() => v.effect(), null);
      const glass = isA(effect, "UIGlassEffect");
      if (!glass && !managed.has(key) && !isA(effect, "UIBlurEffect")) return;
      const content = safe(() => v.contentView(), null);
      const accent = (glass && isAccent(safe(() => effect.tintColor(), null))) ||
        (content && isAccent(safe(() => content.backgroundColor(), null)));
      if (!accent && !hasContent(v, 0)) { stock.set(key, n); return; }
      if (!managed.has(key)) managed.set(key, -1); // stock UIBlurEffect: replace it too
      swapGlass(v);
      filled++;
      return;
    }
    if (!full.has(n) || isA(safe(() => v.superview(), null), "UIVisualEffectView")) return;
    const isMat = isA(v, "MTMaterialView");
    const isGlass = /Glass/i.test(n.name);
    if (!isMat && !isGlass && n.name !== "_UIVisualEffectBackgroundView") return;
    if (isGlass) watch(n.name);
    if (isAccent(safe(() => v.backgroundColor(), null))) return; // "on" colour stays
    if (hasContent(v, 0)) { if (isMat) kept = true; return; }
    // Only the bottom material is a background; one above it may be a slider level.
    if (isMat && material) return;
    if (isMat) material = true;
    stock.set(v.hash(), n);
  });

  let own = false;
  if (!filled && (stock.size || !kept)) own = placeBlur(st, r, pct);
  else removeBlur(st);

  st.hidden.forEach((v, key) => { // no longer a plain background: give it back
    if (!stock.has(key)) { restore(v, "setHidden_"); st.hidden.delete(key); }
  });
  if (own || filled) stock.forEach((n, key) => { // never hide without a blur in place
    st.hidden.set(key, n.view);
    change(n.view, "isHidden", "setHidden_", true);
    once("hid:" + n.name, "hidden: " + n.name);
  });
  return own ? "own" : filled ? "swap" : kept ? "native" : "";
}

// For the log: which full-size layers carry their own colour (grey stubs show up here).
function colours(nodes) {
  return nodes.filter((n) => n.view).map((n) => {
    const c = safe(() => n.view.backgroundColor(), null);
    return c ? n.name + "[" + safe(() => c.description(), "?") + "]" : null;
  }).filter(Boolean).join("; ");
}

// One line per module type; full class list only for problems.
function report(kind, w, h, nodes, bg, blurred, r) {
  if (!flag("debug")) return;
  const size = kind + " " + Math.round(w) + "x" + Math.round(h);
  const problem = !bg.length || (flag("ios18Blur") && !blurred);
  const key = "rep:" + size + ":" + blurred + ":" + problem;
  if (!logged[key]) {
    const names = problem ? " views: " + Array.from(new Set(nodes.filter((n) => n.view).map((n) => n.name))).join(",") : "";
    once(key, (problem ? "PROBLEM " : "ok ") + size + " r=" + Math.round(r) + " bg=" + bg.length +
      " blur=" + (blurred || "none") + names);
  }
  if (!logged["col:" + size]) once("col:" + size, "colours " + size + ": " + (colours(bg) || "none"));
}

const isRoot = (v) => ROOTS.some((name) => isA(v, name));
const isLarge = (v) => {
  const b = safe(() => v.bounds(), null);
  return !!b && b[2] >= 200 && b[3] >= 300;
};
function isExpanded(v) {
  const b = safe(() => v.bounds(), null);
  return !!b && b[2] > 200 && b[3] > 300;
}
const windowOf = (v) => safe(() => v.window(), null);
const isShown = (w) => !!w && !safe(() => w.isHidden(), false) && !(safe(() => w.alpha(), 1) < 0.01);

// Outermost collapsed module that holds the view. Nothing inside an expanded
// media module is ours: it stays completely stock.
function rootOf(view) {
  let v = view, found = null;
  for (let i = 0; v && i < 14; i++) {
    if (isRoot(v)) {
      if (!isExpanded(v)) found = v;
      else { const st = states.get(v.hash()); if (st && st.media) return null; }
    }
    v = safe(() => v.superview(), null);
  }
  return found;
}

function stateFor(root) {
  const key = root.hash();
  let st = states.get(key);
  if (!st) states.set(key, st = { root, blur: null, hidden: new Map(), player: false,
    media: false, sig: null, ok: false, walkedAt: 0, pending: false, settled: false, tries: 0, probe: null });
  return st;
}

function tree(root) {
  const seen = new Set(); // our own blur views are not part of the module
  states.forEach((s) => { if (s.blur) safe(() => seen.add(s.blur.layer().hash())); });
  const nodes = [];
  walk(root.layer(), 0, nodes, seen);
  return nodes;
}

// Undo every change in a subtree (the player was styled while it was collapsed).
function unstyle(nodes) {
  nodes.forEach((n) => {
    unround(n);
    if (!n.view) return;
    const key = n.view.hash(), st = states.get(key);
    if (st) release(st);
    managed.delete(key);
    ["setEffect_", "setHidden_", "setBackgroundColor_"].forEach((s) => restore(n.view, s));
  });
}

// For the log, once: the hierarchy of a large view, so it can be targeted safely.
function dumpTree(view) {
  if (!view || !flag("debug") || logged.tree) return;
  once("tree", "expanded tree:\n" + tree(view).filter((n) => n.view)
    .map((n) => " ".repeat(n.depth) + n.name + " " + Math.round(n.w) + "x" + Math.round(n.h)).join("\n"));
}

// ---- Cache ----
// Cheap upkeep of a finished module. false means a full pass is needed.
function maintain(st) {
  if (st.blur && !safe(() => st.blur.superview(), null)) return false;
  if (st.probe && !same(safe(() => st.probe.layer.cornerRadius(), null), st.probe.r)) return false;
  if (flag("ios18Blur")) st.hidden.forEach((v) => change(v, "isHidden", "setHidden_", true));
  return true;
}

// One trailing full pass after animation or late glass.
function settle(st) {
  if (st.pending) return;
  st.pending = true;
  after(0.25, () => {
    st.pending = false;
    safe(() => { const root = rootOf(st.root); if (root) apply(root, true); }, null, "settle");
  });
}

// force: ignore the cache. always: also when Control Center is hidden (start, settings).
function apply(root, force, always) {
  if (busy || !active()) return;
  const b = safe(() => root.bounds(), null);
  if (!b) return;
  const w = b[2], h = b[3];
  if (!(w > 1 && h > 1)) return;
  const st = stateFor(root);
  const win = windowOf(root);
  // A module that was done once is left alone while it is off screen.
  if (!always && st.walkedAt && !isShown(win)) return;
  const expanded = isExpanded(root);
  const sig = Math.round(w) + "x" + Math.round(h) + ":" + materialIndex() + ":" + flag("ios18Blur");
  const now = Date.now();
  if (!force && st.sig === sig && st.ok && (expanded || maintain(st))) return;
  if (!force && !expanded && st.walkedAt && now - st.walkedAt < 150) { // animation tick
    maintain(st);
    settle(st);
    return;
  }

  busy = true;
  try {
    st.walkedAt = now;
    if (win) safe(() => ccWindows.add(win.hash()));
    if (expanded) {
      release(st);
      const nodes = tree(root);
      st.media = nodes.some((n) => MEDIA.test(n.name));
      unstyle(nodes);
      dumpTree(root);
      once("exp:" + st.media, "expanded media=" + st.media + ": left stock");
      st.sig = sig;
      st.ok = st.media || ++st.tries >= 3; // media views may load late
      return;
    }
    st.media = false;
    st.sig = sig;
    const nodes = tree(root);
    if (!nodes.length) { st.ok = false; return; }
    // A nested module that was handled on its own must not keep a second blur.
    nodes.forEach((n) => {
      const other = n.view && states.get(n.view.hash());
      if (other && other !== st) release(other);
    });

    const kind = kindOf(w, h);
    const { pct, r } = radiusFor(kind, w, h);
    const isBg = (n) => n.w >= w * 0.85 && n.h >= h * 0.85 && n.w <= w * 1.15 && n.h <= h * 1.15;
    const bg = nodes.filter((n) => isBg(n) && !STATE.test(n.name));
    if (kind === "large" && isPlayer(w, h, nodes)) st.player = true;

    // Outer shape, also for the player, so it matches the other large modules.
    bg.forEach((n) => roundNode(n, r, pct));
    // Pressed / selected layers: same shape only, never hidden or replaced.
    nodes.filter((n) => isBg(n) && STATE.test(n.name)).forEach((n) => roundNode(n, r, pct));
    // Inner circles, except in the player: artwork and transport stay stock.
    if (!st.player) nodes.filter((n) => !isBg(n) && n.view && /Button|Toggle/i.test(n.name) &&
        n.w >= 30 && n.w <= 100 && Math.abs(n.w - n.h) < 4)
      .forEach((n) => { const x = radiusFor("button", n.w, n.h); roundNode(n, x.r, x.pct); });
    st.probe = bg.length ? { layer: bg[0].layer, r } : null;

    const blurred = flag("ios18Blur") ? classicBlur(st, nodes, bg, r, pct) : "";
    st.ok = !flag("ios18Blur") || !!blurred;
    st.tries = st.ok ? 0 : st.tries + 1;
    report(kind, w, h, nodes, bg, blurred, r);
  } finally { busy = false; }
}

// Scans every module class: only at start, on a settings change, or with hooks off.
function applyAll(all) {
  if (!active()) return;
  const roots = new Map();
  ROOTS.forEach((name) => {
    if (!klass(name)) { once(name, name + ": class NOT found"); return; }
    const list = views(name) || [];
    if (list.length) once(name, name + ": " + list.length + " view(s)");
    list.forEach((v) => safe(() => {
      const root = isRoot(v) && isExpanded(v) ? v : rootOf(v);
      if (root) roots.set(root.hash(), root);
    }, null, "find " + name));
  });
  roots.forEach((v) => safe(() => apply(v, all, all), null, "apply"));
}

// Synchronous: runs in the same pass as the hooked call, before the frame is drawn.
function touch(view, force) {
  if (busy || !active() || !flag("hook")) return;
  safe(() => {
    const root = isRoot(view) && isExpanded(view) ? view : rootOf(view);
    if (root) apply(root, force);
  }, null, "hook");
}

// The hottest path: an unchanged view costs a hash and its bounds, nothing more.
function onLayout(view) {
  if (busy || !active() || !flag("hook")) return;
  safe(() => {
    const key = view.hash(), size = String(view.bounds());
    const f = fast.get(key);
    if (f && f.size === size && f.st.ok) {
      const now = Date.now();
      if (now - f.checked < 250) return;
      f.checked = now;
      if (!isShown(windowOf(view)) || maintain(f.st)) return;
    }
    const root = isRoot(view) && isExpanded(view) ? view : rootOf(view);
    if (!root) return;
    apply(root, false);
    const st = states.get(root.hash());
    if (st) fast.set(key, { st, size, checked: Date.now() });
  }, null, "layout");
}

// Glass and effects exist all over SpringBoard: leave at once unless it is ours.
function glassEvent(view) {
  if (busy || !active() || !flag("hook") || !flag("ios18Blur")) return;
  safe(() => {
    const win = windowOf(view);
    if (!win || !ccWindows.has(win.hash()) || !isShown(win)) return;
    if (isLarge(view)) { dumpTree(view.superview()); return; } // never cover a large card
    touch(view, true);
  }, null, "glass hook");
}

// Hook a glass class the first time we meet it: Swift names change between builds.
function watch(name) {
  if (watched.has(name) || !cls(name)) return;
  watched.add(name);
  after(0, () => safe(() => hook(name, "didMoveToWindow", (self, orig) => {
    orig();
    glassEvent(self);
  }), null, "watch " + name));
}

// Only a real change of state counts: CC syncs every button when it opens.
function onState(view, sel, value) {
  if (busy || !active() || !flag("hook")) return;
  safe(() => {
    const key = view.hash() + sel, now = !!value && value !== "0";
    const before = selected.get(key) || false;
    selected.set(key, now);
    if (before === now || !isShown(windowOf(view))) return;
    touch(view, false);
    after(0.35, () => touch(view, true)); // after the press animation
  }, null, "state");
}

// Hooks are always installed; the "hook" switch is read each time they fire.
function installHooks() {
  ROOTS.forEach((name) => {
    if (!klass(name)) return;
    safe(() => hook(name, "layoutSubviews", (self, orig) => { orig(); onLayout(self); }), null, name + " layout");
    safe(() => hook(name, "didMoveToWindow", (self, orig) => {
      orig();
      safe(() => {
        fast.delete(self.hash());
        if (!windowOf(self)) return; // leaving the screen
        touch(self, false);
        const root = rootOf(self), st = root && states.get(root.hash());
        if (st && !st.settled) { st.settled = true; settle(st); } // late glass, once
      }, null, "attach");
    }), null, name + " window");
    ["setHighlighted:", "setSelected:"].forEach((sel) => {
      if (!safe(() => cls(name).instancesRespondToSelector_(sel), false)) return;
      safe(() => hook(name, sel, (self, orig, value) => { orig(value); onState(self, sel, value); }), null, name + " " + sel);
    });
  });
  watch("UIKit._GlassGroupView");
  // iOS puts glass back on press / state change: swap it again, without a walk.
  if (!klass("UIVisualEffectView")) return;
  safe(() => hook("UIVisualEffectView", "setEffect:", (self, orig, effect) => {
    orig(effect);
    if (busy || !isA(effect, "UIGlassEffect") || !active() || !flag("hook") || !flag("ios18Blur")) return;
    safe(() => {
      if (!managed.has(self.hash())) { glassEvent(self); return; }
      busy = true;
      try { swapGlass(self); } finally { busy = false; }
    }, null, "effect hook");
  }), null, "setEffect:");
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
  applyAll(true);
}

// With hooks on, the timer never scans: it only retries modules left unfinished.
let tick = 0;
function fallback() {
  if (!flag("hook")) { applyAll(false); return; }
  if (++tick % 6 || !active()) return; // every 3 s
  states.forEach((st) => {
    if (!st.ok && st.tries < 3 && isShown(windowOf(st.root))) touch(st.root, false);
  });
}

logSettings();
installHooks();
applyAll(true); // first pass now, not after the first timer tick
every(0.5, fallback);
onPrefs(refresh);
onSwitch((value) => { on = value; refresh(); });
