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
const cards = new Map();     // glass view hash -> large media card we replaced
const notCard = new Map();   // glass view hash -> failed checks (content may load late)
const seenGlass = new Set(); // glass views that already caused a full pass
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
    notCard.clear();
    seenGlass.clear();
    if (keepBlur) { states.forEach((st) => { st.sig = null; st.tries = 0; }); return; }
    cards.forEach(removeBlur);
    cards.clear();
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
  // A neutral effect-background view outside any effect view is a flat grey fill.
  const fills = player ? [] : bg.filter((n) => n.view && n.name === "_UIVisualEffectBackgroundView" &&
    !isA(safe(() => n.view.superview(), null), "UIVisualEffectView") && !hasContent(n.view, 0) &&
    !isAccent(safe(() => n.view.backgroundColor(), null)));

  const native = bg.some(isMaterial);
  // No glass yet is normal on the first frame: put our blur there before it arrives.
  const need = !covered && (glass.length > 0 || (!native && !player));
  let own = false;
  if (need) {
    // The player keeps its stock shape, so take the radius from its own layers.
    const stock = player ? Math.max(0, ...bg.map((n) => Number(safe(() => n.layer.cornerRadius(), 0)) || 0)) : 0;
    own = placeBlur(st, stock || r, pct);
  } else if (covered || !st.hidden.size) removeBlur(st);

  if (own || covered) glass.concat(fills).forEach((n) => { // never hide without a blur in place
    st.hidden.set(n.view.hash(), n.view);
    change(n.view, "isHidden", "setHidden_", true);
    once("hid:" + n.name, "hidden: " + n.name);
  });
  return own ? "own" : swapped ? "swap" : native ? "native" : "";
}

// For the log: which full-size layers carry their own colour (grey stubs show up here).
function colours(nodes) {
  return nodes.filter((n) => n.view).map((n) => {
    const c = safe(() => n.view.backgroundColor(), null);
    return c ? n.name + "[" + safe(() => c.description(), "?") + "]" : null;
  }).filter(Boolean).join("; ");
}

// One line per module type; full class list only for problems.
function report(kind, w, h, nodes, bg, blurred, r, player) {
  const size = kind + " " + Math.round(w) + "x" + Math.round(h);
  const problem = !bg.length || (flag("ios18Blur") && !blurred && !player);
  const names = problem ? " views: " + Array.from(new Set(nodes.filter((n) => n.view).map((n) => n.name))).join(",") : "";
  once("rep:" + size + ":" + blurred + ":" + problem,
       (problem ? "PROBLEM " : "ok ") + size + " r=" + Math.round(r) + " bg=" + bg.length +
       " blur=" + (blurred || "none") + names);
  if (flag("debug")) once("col:" + size, "colours " + size + ": " + (colours(bg) || "none"));
}

const isRoot = (v) => ROOTS.some((name) => isA(v, name));
function isExpanded(v) {
  const b = safe(() => v.bounds(), null);
  return !!b && b[2] > 200 && b[3] > 300;
}

// Outermost collapsed module that holds the view: one module, one blur.
// An expanded media module owns everything inside it.
function rootOf(view) {
  let v = view, found = null;
  for (let i = 0; v && i < 14; i++) {
    if (isRoot(v)) {
      if (!isExpanded(v)) found = v;
      else { const st = states.get(v.hash()); if (st && st.media) return v; }
    }
    v = safe(() => v.superview(), null);
  }
  return found;
}

function stateFor(root) {
  const key = root.hash();
  let st = states.get(key);
  if (!st) states.set(key, st = { root, blur: null, hidden: new Map(), player: false,
    media: false, sig: null, ok: false, walkedAt: 0, pending: false, tries: 0, probe: null });
  return st;
}

function tree(root) {
  const seen = new Set(); // our own blur views are not part of the module
  const skip = (s) => { if (s.blur) safe(() => seen.add(s.blur.layer().hash())); };
  states.forEach(skip);
  cards.forEach(skip);
  const nodes = [];
  walk(root.layer(), 0, nodes, seen);
  return nodes;
}

// ---- Large media card (expanded player / media page) ----
const isLarge = (v) => {
  const b = safe(() => v.bounds(), null);
  return !!b && b[2] >= 200 && b[3] >= 300;
};
const isGlassView = (v) => isA(v, "UIVisualEffectView")
  ? managed.has(v.hash()) || isA(safe(() => v.effect(), null), "UIGlassEffect")
  : /Glass/i.test(className(v));

function hasMedia(view) {
  let v = view;
  for (let i = 0; v && i < 5; i++) {
    if (isA(v, "UIWindow")) return false;
    if (tree(v).some((n) => MEDIA.test(n.name))) return true;
    v = safe(() => v.superview(), null);
  }
  return false;
}

function dropCard(key) {
  const c = cards.get(key);
  if (!c) return;
  removeBlur(c);
  restore(c.view, "setHidden_");
  cards.delete(key);
}

// Only the card background changes: no rounding, no walk over controls or artwork.
function cardPass(view) {
  if (!flag("ios18Blur")) return;
  const key = view.hash();
  if (!isLarge(view)) { dropCard(key); return; }
  let card = cards.get(key);
  if (!card) {
    if ((notCard.get(key) || 0) >= 3) return;
    if (!hasMedia(view)) { notCard.set(key, (notCard.get(key) || 0) + 1); return; }
    card = { view, blur: null };
  }
  if (isA(view, "UIVisualEffectView")) { // keeps its own shape and contentView
    if (swapGlass(view)) {
      cards.set(key, card);
      once("card", "ok expanded media: effect swapped in " + className(view));
    }
    return;
  }
  const name = className(view);
  watch(name);
  if (hasContent(view, 0)) { once("card:" + name, "PROBLEM expanded media: glass holds content: " + name); return; }
  const host = safe(() => view.superview(), null);
  if (!host) return;
  safe(() => {
    if (!card.blur) {
      card.blur = klass("UIVisualEffectView").alloc().initWithEffect_(blurEffect());
      card.blur.setUserInteractionEnabled_(false);
      card.blur.setAutoresizingMask_(18);
      card.material = materialIndex();
    }
    if (card.material !== materialIndex()) {
      card.blur.setEffect_(blurEffect());
      card.material = materialIndex();
    }
    if (!card.blur.superview()) host.insertSubview_belowSubview_(card.blur, view);
    card.blur.setFrame_(view.frame());
    // Stock shape of the glass we replace.
    const radius = safe(() => view.effectiveRadiusForCorner_(1), 0) ||
      safe(() => view.layer().cornerRadius(), 0) || 38;
    card.blur.layer().setCornerRadius_(radius);
    card.blur.layer().setCornerCurve_("continuous");
    card.blur.setClipsToBounds_(true);
    safe(() => { const c = view.cornerConfiguration(); if (c) card.blur.setCornerConfiguration_(c); });
    cards.set(key, card);
    change(view, "isHidden", "setHidden_", true);
    once("card", "ok expanded media: own blur under " + name + " r=" + Math.round(radius));
  }, null, "media card");
}

function expandedPass(st) {
  const nodes = tree(st.root);
  st.media = nodes.some((n) => MEDIA.test(n.name));
  once("exp:" + st.media, "expanded media=" + st.media + " views: " +
    Array.from(new Set(nodes.filter((n) => n.view).map((n) => n.name))).join(","));
  if (st.media) nodes.forEach((n) => {
    // nested modules handled before must not keep their own blur
    const other = n.view && states.get(n.view.hash());
    if (other && other !== st) release(other);
    if (n.view && n.w >= 200 && n.h >= 300 && isGlassView(n.view)) cardPass(n.view);
  });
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
  after(0.25, () => { st.pending = false; safe(() => apply(st.root, true), null, "settle"); });
}

function apply(root, force) {
  if (busy || !active()) return;
  const b = safe(() => root.bounds(), null);
  if (!b) return;
  const w = b[2], h = b[3];
  if (!(w > 1 && h > 1)) return;
  const st = stateFor(root);
  const expanded = isExpanded(root);
  const sig = Math.round(w) + "x" + Math.round(h) + ":" + materialIndex() + ":" + flag("ios18Blur");
  const now = Date.now();
  if (!force && st.sig === sig && st.ok && (expanded || maintain(st))) return;
  if (!force && st.walkedAt && now - st.walkedAt < 150) { // animation tick
    if (!expanded) maintain(st);
    settle(st);
    return;
  }

  busy = true;
  try {
    st.walkedAt = now;
    st.sig = sig;
    if (expanded) { // expanded module: stock shape, blur only behind media
      release(st);
      expandedPass(st);
      st.sig = sig;
      st.ok = true;
      return;
    }
    if (st.media) { // collapsed again
      st.media = false;
      Array.from(cards.keys()).forEach((k) => { if (!isLarge(cards.get(k).view)) dropCard(k); });
    }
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

    // Media views may appear after the first pass; once a player, always a player.
    if (!st.player && kind === "large" && isPlayer(w, h, nodes)) {
      st.player = true;
      nodes.forEach(unround);
      release(st);
      st.sig = sig;
    }
    st.probe = null;
    if (st.player) {
      once("player", "player: radius left stock, including inner circles");
    } else {
      bg.forEach((n) => roundNode(n, r, pct));
      // Pressed / selected layers: same shape only, never hidden or replaced.
      nodes.filter((n) => isBg(n) && STATE.test(n.name)).forEach((n) => roundNode(n, r, pct));
      nodes.filter((n) => !isBg(n) && n.view && /Button|Toggle/i.test(n.name) &&
          n.w >= 30 && n.w <= 100 && Math.abs(n.w - n.h) < 4)
        .forEach((n) => { const x = radiusFor("button", n.w, n.h); roundNode(n, x.r, x.pct); });
      if (bg.length) st.probe = { layer: bg[0].layer, r };
    }

    const blurred = flag("ios18Blur") ? classicBlur(st, nodes, bg, r, pct, st.player) : "";
    st.ok = !flag("ios18Blur") || !!blurred || st.player;
    st.tries = st.ok ? 0 : st.tries + 1;
    report(kind, w, h, nodes, bg, blurred, r, st.player);
  } finally { busy = false; }
}

// all: full pass (start, settings). Otherwise only modules that hooks did not finish.
function applyAll(all) {
  if (!active()) return;
  const roots = new Map();
  ROOTS.forEach((name) => {
    if (!klass(name)) { once(name, name + ": class NOT found"); return; }
    const list = views(name) || [];
    if (list.length) once(name, name + ": " + list.length + " view(s)");
    list.forEach((v) => safe(() => {
      const root = rootOf(v) || v;
      roots.set(root.hash(), root);
    }, null, "find " + name));
  });
  roots.forEach((v) => safe(() => {
    const st = states.get(v.hash());
    if (all || !st || (!st.ok && st.tries < 3)) apply(v, all);
  }, null, "apply"));
  // Media cards that live outside our module classes.
  ["UIVisualEffectView", ...watched].forEach((name) => safe(() => (views(name) || []).forEach((v) => {
    if (isLarge(v) && !cards.has(v.hash()) && isGlassView(v)) {
      busy = true;
      try { cardPass(v); } finally { busy = false; }
    }
  }), null, "cards " + name));
}

// Synchronous: runs in the same pass as the hooked call, before the frame is drawn.
function touch(view, force) {
  if (busy || !active() || !flag("hook")) return;
  safe(() => {
    if (isRoot(view) && isExpanded(view)) { apply(view, force); return; }
    const root = rootOf(view);
    if (root) apply(root, force);
  }, null, "hook");
}

// A glass view was laid out, attached or given a glass effect.
function glassEvent(view) {
  if (busy || !active() || !flag("hook") || !flag("ios18Blur")) return;
  safe(() => {
    const key = view.hash();
    if (cards.has(key) || isLarge(view)) {
      busy = true;
      try { cardPass(view); } finally { busy = false; }
      return;
    }
    const first = !seenGlass.has(key);
    if (first && rootOf(view)) seenGlass.add(key);
    touch(view, first);
  }, null, "glass hook");
}

// Hook a glass class the first time we meet it: Swift names change between builds.
function watch(name) {
  if (watched.has(name) || !cls(name)) return;
  watched.add(name);
  after(0, () => ["didMoveToWindow", "layoutSubviews"].forEach((sel) => safe(() => {
    hook(name, sel, (self, orig) => {
      orig();
      if (!safe(() => self.isHidden(), false)) glassEvent(self);
    });
  }, null, "watch " + sel)));
}

function reapply(view) {
  touch(view, false); // cheap upkeep now
  after(0.35, () => touch(view, true)); // full pass after the press animation
}

// Hooks are always installed; the "hook" switch is read each time they fire.
function installHooks() {
  ROOTS.forEach((name) => {
    if (!klass(name)) return;
    safe(() => hook(name, "layoutSubviews", (self, orig) => { orig(); touch(self, false); }), null, name + " layout");
    safe(() => hook(name, "didMoveToWindow", (self, orig) => {
      orig();
      if (!safe(() => self.window(), true)) return; // leaving the screen
      touch(self, false);
      safe(() => { // glass may arrive later: look once more
        const root = rootOf(self), st = root && states.get(root.hash());
        if (st && active() && flag("hook")) settle(st);
      }, null, "attach");
    }), null, name + " window");
    ["setHighlighted:", "setSelected:"].forEach((sel) => {
      if (!safe(() => cls(name).instancesRespondToSelector_(sel), false)) return;
      safe(() => hook(name, sel, (self, orig, value) => { orig(value); reapply(self); }), null, name + " " + sel);
    });
  });
  // iOS puts glass back on press / state change: swap it again immediately, no walk.
  watch("UIKit._GlassGroupView");
  if (!klass("UIVisualEffectView")) return;
  const onEffect = (self) => {
    if (busy || !active() || !flag("hook") || !flag("ios18Blur")) return;
    safe(() => {
      if (!isA(self, "UIVisualEffectView") || STATE.test(className(self))) return;
      const glass = isA(self.effect(), "UIGlassEffect");
      if (managed.has(self.hash())) {
        if (!glass) return;
        busy = true;
        try { swapGlass(self); } finally { busy = false; }
      } else if (glass) glassEvent(self);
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
  applyAll(true);
}

// With hooks on, the timer is only a rare safety net.
let tick = 0;
function fallback() {
  if (!flag("hook")) applyAll(true);
  else if (++tick % 6 === 0) applyAll(false); // every 3 s
}

logSettings();
installHooks();
applyAll(true); // first pass now, not after the first timer tick
every(0.5, fallback);
onPrefs(refresh);
onSwitch((value) => { on = value; refresh(); });
