// @jinsb
// Private class names are [VERIFY IN DUMP]. Bridge: CGRect = [x, y, w, h].
// Glass is found by what a view IS, not by which module it belongs to.

const CONTAINER = "CCUIContentModuleContentContainerView"; // every module tile
const LOOSE = "CCUIButtonModuleView";                      // controls outside a tile (and subclasses)
const ANCHORS = [LOOSE, "FCUIActivityControl"];            // + rows of the focus menu
const CARD = /ControlTemplate|ActivityControl|MenuItem|ButtonModule/; // cards of an expanded panel
const STATE = /Highlight|Selected|Selection|Active/i;      // pressed / on layers
const PLATE = /Glass|VisualEffectBackground/i;             // private glass renderers
const CONTENT = /Label|ImageView|Button|Control|Slider|Package/i;
const DARK_MATERIALS = [16, 17, 18];
const GLASS_VIEWS = [ // UIKit glass renderers seen in the device log (not CC elements)
  "UIKit._GlassGroupView",
  "_TtC5UIKitP33_0A8B4DB961B57EBA158E8356A5AC0B1F19GlassGroupLayerView",
];
const BLUR_KEYS = /:(setEffect_|setHidden_|setBackgroundColor_)$/;

const undo = new Map();    // hash:setter -> original value
const blurs = new Map();   // host view hash -> { blur, tile }
const hidden = new Map();  // glass view hash -> { view, tile }
const pool = [];           // detached blurs, reused instead of allocating new ones
const owners = new Map();  // view hash -> owning module (cached superview walk)
const BUTTON = /RoundButton|ToggleButton/; // their glass draws the on-state colour
const ours = new Set();    // hashes of our blurs
const managed = new Map(); // effect view hash -> material
const names = new Map();   // view hash -> class name (avoids repeated description())
const modules = new Map(); // module hash -> { view, queued, last }
const logged = {};
const glassSeen = new Map(); // renderer hash -> size already handled
const stateSeen = new Map(); // view hash + selector -> last highlighted / selected value
const KEYS = ["enabled", "radius", "capsuleRadius", "verticalRadius", "largeRadius",
  "continuous", "clip", "glass", "ios18Blur", "material", "hook", "debug", "bgBlurEnabled", "bgBlurStyle", "bgDim"];
let P = {};
let on = true;
let writing = false; // true while we call setEffect_ ourselves

// Switches may arrive as true/false or 1/0 (also as text).
const SWITCHES = { enabled: true, continuous: true, clip: true, glass: true,
  ios18Blur: false, hook: true, debug: true, bgBlurEnabled: false };
const SLIDERS = { radius: 100, capsuleRadius: 100, verticalRadius: 45, largeRadius: 40, material: 1,
  bgBlurStyle: 0, bgDim: 15 };
function readPrefs() {
  KEYS.forEach((k) => {
    const v = pref(k);
    const unset = v === undefined || v === null;
    P[k] = !(k in SWITCHES) ? (unset ? SLIDERS[k] : Number(v))
      : unset ? SWITCHES[k] : v === true || v === 1 || v === "1" || v === "true";
  });
}
readPrefs();
const active = () => on && !!P.enabled;

// err: and NO BLUR are always logged once; ok / panel lines only with Debug log on.
function once(key, text) {
  if (logged[key] || (!P.debug && !/^(err|bad|noblur)/.test(key))) return;
  logged[key] = true;
  log(text);
}
function safe(fn, fallback, tag) {
  try { const v = fn(); return v === undefined ? fallback : v; }
  catch (e) { if (tag) once("err:" + tag, tag + ": " + e); return fallback; }
}
function nameOf(view, hash) {
  let n = names.get(hash);
  if (!n) {
    const m = String(safe(() => view.description(), "")).match(/^<\s*([\w.]+)/);
    n = m ? m[1] : "?";
    names.set(hash, n);
  }
  return n;
}
const isA = (o, name) => !!(o && cls(name) && safe(() => o.isKindOfClass_(cls(name)), false));

// Remember the original once; write only when something differs.
function change(obj, getter, setter, value) {
  safe(() => {
    const key = obj.hash() + ":" + setter;
    const now = obj[getter]();
    if (!undo.has(key)) undo.set(key, { obj, setter, value: now });
    const plain = value === null || typeof value !== "object";
    const same = typeof value === "boolean" ? !!now === value : now === value;
    if (!plain || !same) obj[setter](value);
  }, null, setter);
}

// keepBlur: settings changed but ios18Blur stays on, so do not flash stock glass.
function rollback(keepBlur) {
  writing = true;
  Array.from(undo.entries()).reverse().forEach(([key, u]) => {
    if (keepBlur && BLUR_KEYS.test(key)) return;
    safe(() => u.obj[u.setter](u.value), null, "restore " + u.setter);
    undo.delete(key);
  });
  writing = false;
  if (keepBlur) return;
  blurs.forEach((e) => safe(() => e.blur.removeFromSuperview(), null, "remove blur"));
  blurs.clear(); hidden.clear(); ours.clear(); managed.clear(); pool.length = 0;
}

// ---------- shape ----------
function kindOf(w, h) {
  if (h / w >= 1.6 && w <= 100) return "slider";
  if (w / h >= 1.6 && h <= 100) return "capsule";
  if (Math.max(w, h) <= 100) return "button";
  return "large";
}
const PREF_FOR = { button: "radius", capsule: "capsuleRadius", slider: "verticalRadius", large: "largeRadius" };
function radiusFor(kind, w, h) {
  const pct = Math.min(100, Math.max(0, Number(P[PREF_FOR[kind]]) || 0));
  return { pct, r: Math.min(w, h) / 2 * pct / 100 };
}
const curveFor = (pct) => (P.continuous && pct < 99 ? "continuous" : "circular");

function roundLayer(layer, x) {
  change(layer, "cornerCurve", "setCornerCurve_", curveFor(x.pct));
  change(layer, "cornerRadius", "setCornerRadius_", x.r);
  if (P.clip) change(layer, "masksToBounds", "setMasksToBounds_", true);
}

function roundView(view, x) {
  const layer = view.layer();
  roundLayer(layer, x);
  if (P.glass) {
    const R = cls("UICornerRadius"), C = cls("UICornerConfiguration");
    if (R && C) safe(() => {
      const key = view.hash() + ":setCornerConfiguration_";
      const rec = undo.get(key);
      if (rec && rec.r === x.r) return;
      change(view, "cornerConfiguration", "setCornerConfiguration_",
        C.configurationWithUniformRadius_(R.fixedRadius_(x.r)));
      if (undo.has(key)) undo.get(key).r = x.r;
    }, null, "glass shape");
  }
}

// ---------- blur ----------
const blurEffect = () => cls("UIBlurEffect").effectWithStyle_(
  DARK_MATERIALS[Math.min(2, Math.max(0, Math.round(Number(P.material) || 0)))]);

const effectName = (e) => (String(safe(() => e.description(), "")).match(/^<\s*([\w.]+)/) || [])[1] || "?";

// Do not rely on one class: anything that is not a classic blur or vibrancy counts.
function isGlass(effect) {
  if (!effect) return false;
  const n = effectName(effect);
  if (/Vibrancy|Container|Color|Filter/i.test(n)) return false;
  if (/Glass/i.test(n) || isA(effect, "UIGlassEffect")) return true;
  return !isA(effect, "UIBlurEffect") && !isA(effect, "UIVibrancyEffect");
}

// UIVisualEffectView: swap only the effect. An active (tinted) glass keeps its colour.
function swapGlass(view, effect) {
  const key = view.hash();
  const glass = isGlass(effect);
  if (!glass && !managed.has(key)) return false;
  if (glass) {
    safe(() => {
      const tint = effect.tintColor();
      if (tint) change(view.contentView(), "backgroundColor", "setBackgroundColor_", tint);
    });
    const saved = undo.get(key + ":setEffect_");
    if (saved) saved.value = effect; // roll back to the newest stock effect
  }
  if (glass || managed.get(key) !== P.material) {
    writing = true;
    change(view, "effect", "setEffect_", blurEffect());
    writing = false;
    managed.set(key, P.material);
  }
  return true;
}

// Our own blur at the bottom of a host view (this call worked in 0.3.0).
function ownBlur(key, host, frame, x, tile, fill) {
  return safe(() => {
    let e = blurs.get(key);
    if (!e) {
      e = pool.pop();
      if (!e) {
        const blur = cls("UIVisualEffectView").alloc().initWithEffect_(blurEffect());
        blur.setUserInteractionEnabled_(false);
        ours.add(blur.hash());
        e = { blur, material: P.material };
      }
      e.tile = tile; e.sig = "";
      blurs.set(key, e);
    }
    if (!e.blur.superview()) host.insertSubview_atIndex_(e.blur, 0);
    if (e.material !== P.material) { e.blur.setEffect_(blurEffect()); e.material = P.material; }
    const sig = String(frame) + "/" + x.r + "/" + x.pct + "/" + !!fill;
    if (e.sig === sig) return true;
    e.sig = sig;
    e.blur.setFrame_(frame);
    e.blur.setAutoresizingMask_(18); // follow the host while it animates
    e.blur.layer().setCornerRadius_(x.r);
    e.blur.layer().setCornerCurve_(curveFor(x.pct));
    e.blur.setClipsToBounds_(true);
    // A light fill keeps a slider track visible on a dark background.
    safe(() => e.blur.contentView().setBackgroundColor_(
      cls("UIColor").colorWithWhite_alpha_(1, fill ? 0.1 : 0)), null, "fill");
    return true;
  }, false, "add blur");
}

function dropBlur(key) {
  const e = blurs.get(key);
  if (!e) return;
  safe(() => e.blur.removeFromSuperview(), null, "release blur");
  blurs.delete(key);
  pool.push(e);
}

// Expanded module: give it its stock glass back.
function release(tile) {
  blurs.forEach((e, key) => { if (e.tile === tile) dropBlur(key); });
  hidden.forEach((e, key) => {
    if (e.tile !== tile) return;
    const id = key + ":setHidden_", u = undo.get(id);
    if (u) safe(() => { e.view.setHidden_(u.value); undo.delete(id); }, null, "release glass");
    hidden.delete(key);
  });
}

// ---------- background blur: ONE view in the Control Center window ----------
// It only adds its own view and never edits stock or other tweaks' backgrounds.
// The window hides it together with Control Center, so closed or screen off costs nothing.
const BG_STYLES = [16, 17, 18, 2]; // ultra thin / thin / regular (dark materials) / dark
let backdrop = null;               // { view, win, style, dim, stock, tile, host, shown }
let generation = 0;                // bumping it stops a running sampler
let exactSource = false;           // true once the stock material reports its progress
const wantBackdrop = () => active() && P.bgBlurEnabled;
const bgStyle = () => BG_STYLES[Math.min(3, Math.max(0, Math.round(P.bgBlurStyle || 0)))];

// ---------- swipe progress: only one property (alpha) changes per step ----------
// alpha also scales the dimming, which lives in the blur's contentView.
function setProgress(value) {
  if (!backdrop) return;
  let p = Math.min(1, Math.max(0, Number(value)));
  if (p !== p) return;
  if (p <= 0.001) p = 0; else if (p >= 0.985) p = 1;
  if (p === backdrop.shown) return;
  if (p !== 0 && p !== 1 && Math.abs(p - backdrop.shown) < 0.015) return;
  backdrop.shown = p;
  backdrop.view.setAlpha_(p);
}

// Fallback source: the combined opacity of the views between a module and our host.
function fadeLayers(tile, host) {
  const list = [], stop = host.hash();
  for (let v = tile; v && list.length < 12 && v.hash() !== stop; v = v.superview()) list.push(v.layer());
  return list;
}

// Runs only while the Control Center window is shown: fast while moving, slow when still.
function sample() {
  const mine = ++generation;
  const layers = safe(() => fadeLayers(backdrop.tile, backdrop.host), [], "bg chain");
  let last = -1, still = 0, zero = 0, steps = 0;
  const step = () => {
    if (mine !== generation || !backdrop || exactSource || !hooking() || ++steps > 1500) return;
    safe(() => {
      let p = layers.length ? 1 : NaN;
      for (let i = 0; i < layers.length && p > 0.001; i++) {
        const now = layers[i].presentationLayer() || layers[i];
        p *= now.opacity();
      }
      // No usable value: show the blur fully, as in 1.1.0.
      zero = p <= 0.001 ? zero + 1 : 0;
      if (p !== p || zero > 15) p = 1;
      else if (p > 0.001 && p < 0.985) once("bg:sampled", "ok background follows opacity");
      still = Math.abs(p - last) < 0.015 ? still + 1 : 0;
      last = p;
      setProgress(p);
      after(still > 8 ? 0.15 : 0.033, step);
    }, null, "bg sample");
  };
  step();
}

function onWindowHidden(isHidden) {
  generation++;
  if (isHidden) { setProgress(0); return; } // never leave a layer over the screen
  setProgress(0);
  if (!exactSource) sample();
}

let progressHooked = false;
function hookProgress() {
  if (progressHooked || !P.hook) return;
  progressHooked = true;
  // UIWindow has its own setHidden:, so this is rare. [VERIFY] CC hides its window.
  hook("UIWindow", "setHidden:", (self, orig, value) => {
    orig(value);
    if (backdrop && hooking() && self.hash() === backdrop.win)
      safe(() => onWindowHidden(!!value), null, "bg window");
  });
  // [VERIFY] the stock background material is driven by its weighting (0..1).
  if (safe(() => cls("MTMaterialView").instancesRespondToSelector_("setWeighting:"), false)) {
    hook("MTMaterialView", "setWeighting:", (self, orig, value) => {
      orig(value);
      if (!backdrop || !backdrop.stock || !hooking() || self.hash() !== backdrop.stock) return;
      // A constant 0 or 1 says nothing; an in-between value proves it is a progress.
      if (!exactSource && value > 0.001 && value < 0.985) {
        exactSource = true; generation++;
        once("bg:weighting", "ok background follows weighting");
      }
      if (exactSource) safe(() => setProgress(value), null, "bg weighting");
    });
  }
}

function removeBackdrop() {
  generation++;
  if (!backdrop) return;
  safe(() => backdrop.view.removeFromSuperview(), null, "bg remove");
  backdrop = null;
}

function paintBackdrop() {
  const style = bgStyle(), dim = Math.min(70, Math.max(0, P.bgDim || 0));
  if (backdrop.style !== style) {
    backdrop.view.setEffect_(cls("UIBlurEffect").effectWithStyle_(style));
    backdrop.style = style;
  }
  if (backdrop.dim !== dim) {
    backdrop.view.contentView().setBackgroundColor_(cls("UIColor").colorWithWhite_alpha_(0, dim / 100));
    backdrop.dim = dim;
  }
}

// Just above the stock full-screen material if there is one, else at the bottom of the window.
function backdropPlace(tile, win) {
  const chain = [tile];
  const winKey = win.hash();
  for (let v = tile; chain.length < 20 && v.hash() !== winKey;) {
    v = v.superview();
    if (!v) break;
    chain.push(v);
  }
  const size = win.bounds();
  let place = { host: win, index: 0, above: "window", stock: null };
  for (let i = chain.length - 1; i > 0; i--) {
    const subs = chain[i].subviews() || [], child = chain[i - 1].hash();
    for (let j = 0; j < subs.length && subs[j].hash() !== child; j++) {
      const b = subs[j].bounds();
      if (/MaterialView/.test(nameOf(subs[j], subs[j].hash())) &&
          b[2] >= size[2] * 0.95 && b[3] >= size[3] * 0.95)
        place = { host: chain[i], index: j + 1, above: nameOf(subs[j], subs[j].hash()), stock: subs[j].hash() };
    }
  }
  return place;
}

function ensureBackdrop(tile) {
  if (!wantBackdrop()) return;
  safe(() => {
    const win = tile.window();
    if (!win) return;
    const key = win.hash();
    if (backdrop && backdrop.win === key && backdrop.view.superview()) return; // usual exit
    const winName = nameOf(win, key);
    // Never blur a window that might be the whole screen's.
    if (!/ControlCenter/i.test(winName)) { once("err:bgwin", "err: background: unexpected window " + winName); return; }
    removeBackdrop();
    const view = cls("UIVisualEffectView").alloc().initWithEffect_(cls("UIBlurEffect").effectWithStyle_(bgStyle()));
    ours.add(view.hash());
    view.setUserInteractionEnabled_(false);
    const place = backdropPlace(tile, win);
    view.setFrame_(place.host.bounds());
    view.setAutoresizingMask_(18);
    place.host.insertSubview_atIndex_(view, place.index);
    backdrop = { view, win: key, style: bgStyle(), dim: -1,
      stock: place.stock, tile, host: place.host, shown: 1 };
    paintBackdrop();
    hookProgress();
    once("bg", "ok background above " + place.above + " in " + winName);
  }, null, "background");
}

// After a settings change or the on/off switch.
function syncBackdrop() {
  if (!wantBackdrop()) { removeBackdrop(); return; }
  if (!backdrop) return;       // the sweep below creates it
  ours.add(safe(() => backdrop.view.hash(), 0));
  safe(paintBackdrop, null, "background paint");
  generation++;
  if (!P.hook) safe(() => setProgress(1), null, "bg reset"); // no hooks: plain on
  else { hookProgress(); if (!exactSource) safe(() => { if (!backdrop.tile.window().isHidden()) sample(); }, null, "bg resume"); }
}

// ---------- one pass over one module (views only, no full layer walk) ----------
// Walk LAYERS: UIKit keeps glass renderers that -subviews does not list.
function collect(layer, depth, parent, out, steps) {
  if (!layer || out.length >= 250 || depth > 14 || ++steps.n > 700) return;
  const owner = safe(() => layer.delegate(), null);
  let node = parent;
  if (owner && isA(owner, "UIView")) {
    const hash = safe(() => owner.hash(), null);
    if (hash === null || ours.has(hash)) return;
    const name = nameOf(owner, hash);
    const b = safe(() => owner.bounds(), [0, 0, 0, 0]);
    node = { view: owner, name, depth, w: b[2], h: b[3],
             isEffect: /VisualEffectView$/.test(name) || isA(owner, "UIVisualEffectView"),
             parentIsEffect: !!(parent && parent.isEffect), parent: parent && parent.view,
             inButton: !!(parent && parent.inButton) || BUTTON.test(name) };
    out.push(node);
    depth++;
  }
  (safe(() => layer.sublayers(), []) || []).forEach((l) => collect(l, depth, node, out, steps));
}
const viewsOf = (root) => { const out = []; collect(root.layer(), 0, null, out, { n: 0 }); return out; };

const hasContent = (all, i) => {
  for (let j = i + 1; j < all.length && all[j].depth > all[i].depth; j++)
    if (CONTENT.test(all[j].name)) return true;
  return false;
};

function apply(root) {
  const b = safe(() => root.bounds(), null);
  if (!b) return;
  const w = b[2], h = b[3];
  if (!(w > 1 && h > 1)) return;
  const tile = root.hash();
  if (P.bgBlurEnabled && !backdrop && isA(root, CONTAINER)) ensureBackdrop(root);
  if (w > 200 && h > 300) { release(tile); panel(root, tile); return; } // expanded module
  release("panel:" + tile);
  const all = viewsOf(root);
  if (!all.length) return;

  const kind = kindOf(w, h), base = radiusFor(kind, w, h);
  const player = kind === "large" && w / h > 0.8 && w / h < 1.25 &&
    all.some((n) => /MRU|NowPlaying|Media|Transport|Artwork|Slider/i.test(n.name));
  const full = (n) => n.w >= w * 0.85 && n.h >= h * 0.85 && n.w <= w * 1.15 && n.h <= h * 1.15;
  const small = (n) => n.w >= 30 && n.w <= 100 && Math.abs(n.w - n.h) < 4;

  // Outer shape: every module, the player too (largeRadius).
  // Inner buttons and circles: never inside the player.
  all.forEach((n) => {
    if (full(n)) {
      roundView(n.view, base);
      (safe(() => n.view.layer().sublayers(), []) || []).forEach((l) => safe(() => {
        const s = l.bounds();
        if (!l.delegate() && s[2] >= w * 0.85 && s[3] >= h * 0.85) roundLayer(l, base);
      }));
    } else if (!player && small(n) && /Button|Toggle/i.test(n.name)) {
      roundView(n.view, radiusFor("button", n.w, n.h));
    }
  });

  if (P.ios18Blur) blurModule(root, tile, all, { w, h, kind, base, player, full, small });
}

function blurModule(root, tile, all, m) {
  if (!cls("UIBlurEffect") || !cls("UIVisualEffectView")) { once("err:cls", "err: blur classes not found"); return; }
  // Shape of a blur that replaces inner glass. Inside the player: the stock shape.
  const innerShape = (n) => {
    if (!m.player && m.small(n)) return radiusFor("button", n.w, n.h);
    const r = safe(() => n.view.layer().cornerRadius(), 0);
    return { r: r || (Math.abs(n.w - n.h) < 4 ? n.w / 2 : 0), pct: 100 };
  };
  let swapped = 0, plates = 0, material = 0, fullSwap = false;
  const glassViews = [], effects = [];
  all.forEach((n, i) => {
    if (/MTMaterialView/.test(n.name)) { if (m.full(n)) material++; return; }
    if (STATE.test(n.name) || n.inButton) return;
    if (n.isEffect) {
      const effect = safe(() => n.view.effect(), null);
      if (effect) effects.push(effectName(effect));
      if (!swapGlass(n.view, effect)) return;
      swapped++;
      if (m.full(n)) fullSwap = true;
      else {
        const x = innerShape(n), layer = n.view.layer();
        change(layer, "cornerRadius", "setCornerRadius_", x.r);
        change(n.view, "clipsToBounds", "setClipsToBounds_", true);
      }
    } else if (i > 0 && PLATE.test(n.name) && !hasContent(all, i) &&
               !(n.parentIsEffect && !/Glass/i.test(n.name))) {
      glassViews.push(n);
    }
  });

  // Base blur under the module, also before any glass exists.
  const key = root.hash();
  let base = false;
  if (fullSwap) dropBlur(key);
  else base = ownBlur(key, root, root.bounds(), m.base, tile, m.kind === "slider");

  glassViews.forEach((n) => {
    // Never hide glass without something in its place.
    let ok = m.full(n) && (base || fullSwap);
    if (!m.full(n)) ok = safe(() => ownBlur(n.view.hash(), n.view.superview() || n.parent, n.view.frame(), innerShape(n), tile), false);
    if (!ok) return;
    change(n.view, "isHidden", "setHidden_", true);
    hidden.set(n.view.hash(), { view: n.view, tile });
    plates++;
  });

  const size = m.kind + " " + Math.round(m.w) + "x" + Math.round(m.h);
  const stats = " swapped=" + swapped + " hidden=" + plates + " base=" + (base ? 1 : 0) + " material=" + material;
  if (swapped || plates || base) once("ok:" + size, "ok " + size + stats);
  else once("bad:" + size, "NO BLUR: " + size + stats + " effects=" + (effects.join(",") || "-") +
       " views: " + Array.from(new Set(all.map((n) => n.name))).join(","));
}

// Expanded module (network, focus, player): blur its cards, or the panel itself.
// Shapes stay stock here, so inner circles are never touched.
function panel(root, tile) {
  if (!P.ios18Blur || !cls("UIBlurEffect") || !cls("UIVisualEffectView")) return;
  const id = "panel:" + tile;
  const all = viewsOf(root);
  const cards = [];
  let inside = Infinity;
  all.forEach((n, i) => {
    if (n.depth > inside) return;
    inside = Infinity;
    if (i > 0 && n.w >= 100 && n.h >= 55 && (CARD.test(n.name) || isA(n.view, "UIControl"))) {
      cards.push(n); inside = n.depth;
    }
  });
  const shape = (view, w, h) => {
    const r = safe(() => view.layer().cornerRadius(), 0);
    return { r: r || (w / h >= 1.8 ? h / 2 : 32), pct: 50 };
  };
  const media = all.some((n) => /MediaControls|NowPlaying/.test(n.name));
  const targets = cards.length && !media ? cards : all.slice(0, 1);
  let covered = 0, swapped = 0, hiddenCount = 0;
  targets.forEach((n) => {
    if (safe(() => ownBlur(n.view.hash(), n.view, n.view.bounds(), shape(n.view, n.w, n.h), id), false)) covered++;
  });
  all.forEach((n, i) => {
    if (STATE.test(n.name) || n.inButton) return;
    if (n.isEffect) {
      if (swapGlass(n.view, safe(() => n.view.effect(), null))) swapped++;
    } else if (i > 0 && PLATE.test(n.name) && !hasContent(all, i) && covered === targets.length) {
      change(n.view, "isHidden", "setHidden_", true);
      hidden.set(n.view.hash(), { view: n.view, tile: id });
      hiddenCount++;
    }
  });
  once("panel:" + cards.length + ":" + Math.round(root.bounds()[3]), "panel cards=" + cards.length +
       " blur=" + covered + " swapped=" + swapped + " hidden=" + hiddenCount +
       (covered === targets.length ? "" : " views: " + Array.from(new Set(all.map((n) => n.name))).join(",")));
}

// ---------- scheduling: one queued pass per module, no repeated work ----------
const sizeOf = (b) => Math.round(b[2]) + "x" + Math.round(b[3]);
const GAP = 300; // ms between two walks of the same module

// force = false: walk only a new module or one that changed its size.
function queue(view, delay, force) {
  if (!active() || !view) return;
  const key = view.hash();
  let m = modules.get(key);
  if (!m) { m = { view, queued: false, late: false, size: "", last: 0 }; modules.set(key, m); }
  if (m.queued) return;
  if (!force && m.size === safe(() => sizeOf(view.bounds()), "")) return;
  m.queued = true;
  // A stretching slider or a growing panel gets one walk per GAP, not one per frame.
  const wait = Math.max(delay || 0.01, (GAP - (Date.now() - m.last)) / 1000);
  after(wait, () => {
    m.queued = false;
    if (!active()) return;
    safe(() => {
      const b = m.view.bounds();
      m.size = sizeOf(b);
      m.last = Date.now();
      apply(m.view);
      // An expanded panel fills in after it has grown: one more pass.
      if (b[2] > 200 && b[3] > 300 && !m.late) {
        m.late = true;
        after(0.35, () => { m.late = false; if (active()) safe(() => apply(m.view), null, "panel"); });
      }
    }, null, "apply");
  });
}

// Tile or anchor control that holds a view; false inside a round button, null outside.
// Cached, also the "outside" answer, so system glass elsewhere costs one hash() call.
function ownerOf(view, hash) {
  const hit = owners.get(hash);
  if (hit && (hit.owner !== null || Date.now() < hit.until)) return hit.owner;
  let v = view, top = view, found = null;
  for (let i = 0; v && i < 14; i++) {
    const name = nameOf(v, v.hash());
    if (BUTTON.test(name)) { found = false; break; }
    if (isA(v, CONTAINER)) { found = v; break; }
    if (!found && ANCHORS.some((a) => isA(v, a))) found = v;
    top = v;
    v = safe(() => v.superview(), null);
  }
  // Not yet in a window: ask again next time.
  if (found === null && !isA(top, "UIWindow")) return null;
  if (owners.size > 1500) owners.clear();
  owners.set(hash, { owner: found, until: Date.now() + 30000 });
  return found;
}

// A glass renderer laid out. Cheapest exits first.
function onGlass(view) {
  if (view.isHidden()) return;
  const key = view.hash();
  const ours_ = hidden.get(key);
  if (ours_) { change(view, "isHidden", "setHidden_", true); return; } // iOS showed it again
  const owner = ownerOf(view, key);
  if (!owner) return;
  const b = view.bounds(), size = sizeOf(b);
  if (glassSeen.get(key) === size) return; // already decided for this size
  glassSeen.set(key, size);
  const tile = owner.hash();
  if (blurs.has(tile)) { // prepared module: hide directly, no module walk
    const o = owner.bounds();
    if (b[2] >= o[2] * 0.85 && b[3] >= o[3] * 0.85 && !hasContent(viewsOf(view), 0)) {
      change(view, "isHidden", "setHidden_", true);
      hidden.set(key, { view, tile });
      return;
    }
  }
  queue(owner, 0.01, true);
}

function discover() {
  const list = [];
  if (cls(CONTAINER)) (views(CONTAINER) || []).forEach((v) => list.push(v));
  ANCHORS.forEach((a) => {
    if (cls(a)) (views(a) || []).forEach((v) => {
      const o = ownerOf(v, v.hash());
      if (!o || o.hash() === v.hash()) list.push(v); // not inside a tile
    });
  });
  return list;
}

// all: every module, also hidden ones, so they are ready before the first swipe.
function sweep(all) {
  if (!active()) return;
  let i = 0; // spread over several main-queue turns
  discover().forEach((v) => queue(v, 0.01 + 0.012 * i++, all));
}

let hooksInstalled = false;
const hooking = () => active() && P.hook;
function installHooks() {
  if (hooksInstalled || !P.hook) return;
  hooksInstalled = true;
  if (cls(CONTAINER)) {
    // isA: a hook on an inherited method may also see other views.
    hook(CONTAINER, "didMoveToWindow", (self, orig) => {
      orig();
      if (hooking() && (modules.has(self.hash()) || isA(self, CONTAINER))) {
        ensureBackdrop(self); // cheap when already there; returns at once if switched off
        queue(self, 0.01);
      }
    });
    hook(CONTAINER, "layoutSubviews", (self, orig) => {
      orig();
      if (hooking() && (modules.has(self.hash()) || isA(self, CONTAINER))) queue(self);
    });
  }
  // A glass renderer that appears while the panel opens: cover it in its first layout.
  GLASS_VIEWS.forEach((name) => {
    if (!cls(name)) return;
    hook(name, "layoutSubviews", (self, orig) => {
      orig();
      if (hooking() && P.ios18Blur) safe(() => onGlass(self), null, "glass hook");
    });
  });
  if (cls("UIVisualEffectView")) {
    // Glass installed while the panel opens or after a tap: replace it at once.
    hook("UIVisualEffectView", "setEffect:", (self, orig, effect) => {
      orig(effect);
      if (writing || !hooking() || !P.ios18Blur || !effect) return;
      safe(() => {
        const key = self.hash();
        if (ours.has(key) || (!managed.has(key) && !ownerOf(self, key))) return;
        if (isGlass(effect)) swapGlass(self, effect);
      }, null, "setEffect hook");
    });
  }
  ["setHighlighted:", "setSelected:"].forEach((sel) => {
    if (!safe(() => cls(LOOSE).instancesRespondToSelector_(sel), false)) return;
    hook(LOOSE, sel, (self, orig, value) => {
      orig(value);
      if (!hooking()) return;
      const key = self.hash() + sel;
      if (stateSeen.get(key) === !!value) return; // same state set again
      stateSeen.set(key, !!value);
      const owner = ownerOf(self, self.hash());
      if (owner) queue(owner, 0.05, true);
    });
  });
}

// With hooks on, events do the work and the timer is a rare safety net.
// jinsb itself rests timers while the display is off.
let slowTimer = false, fastTimer = false;
function installTimer() {
  if (P.hook && !slowTimer) { slowTimer = true; every(30, () => { if (P.hook) sweep(false); }); }
  if (!P.hook && !fastTimer) { fastTimer = true; every(1, () => { if (!P.hook) sweep(false); }); }
}

function refresh() {
  const before = P.ios18Blur;
  readPrefs();
  rollback(active() && P.ios18Blur);
  owners.clear(); glassSeen.clear(); stateSeen.clear();
  syncBackdrop();
  if (before !== P.ios18Blur) Object.keys(logged).forEach((k) => delete logged[k]);
  installHooks();
  installTimer();
  sweep(true);
}

installHooks();
once("start", "start: enabled=" + P.enabled + " ios18Blur=" + P.ios18Blur + " hook=" + P.hook +
     " large=" + P.largeRadius);
sweep(true);
installTimer();
onPrefs(refresh);
onSwitch((value) => { on = value; refresh(); });
