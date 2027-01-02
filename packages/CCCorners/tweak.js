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
const KEYS = ["enabled", "radius", "capsuleRadius", "verticalRadius", "largeRadius",
  "continuous", "clip", "glass", "ios18Blur", "material", "hook", "debug"];
let P = {};
let on = true;
let writing = false; // true while we call setEffect_ ourselves

// Switches may arrive as true/false or 1/0 (also as text).
const SWITCHES = { enabled: true, continuous: true, clip: true, glass: true,
  ios18Blur: false, hook: true, debug: true };
const SLIDERS = { radius: 100, capsuleRadius: 100, verticalRadius: 45, largeRadius: 40, material: 1 };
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

function once(key, text) {
  if (P.debug && !logged[key]) { logged[key] = true; log(text); }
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
function entry(view) {
  const key = view.hash();
  let m = modules.get(key);
  if (!m) { m = { view, queued: false, size: "" }; modules.set(key, m); }
  return m;
}

// force = false: walk only if the module was never done or changed its size.
// So opening Control Center costs one bounds() call per prepared module.
function queue(view, delay, force) {
  if (!active() || !view) return;
  const m = entry(view);
  if (m.queued) return;
  const size = safe(() => String(view.bounds()), "");
  if (!force && m.size === size) return;
  m.queued = true;
  after(delay || 0.01, () => {
    m.queued = false;
    if (!active()) return;
    safe(() => {
      const b = m.view.bounds();
      m.size = String(b);
      apply(m.view);
      // An expanded panel fills in after it has grown: one more pass.
      if (b[2] > 200 && b[3] > 300) after(0.35, () => safe(() => apply(m.view), null, "panel"));
    }, null, "apply");
  });
}

// Tile that holds a view, or null (the view is not part of Control Center).
function tileOf(view) {
  let v = view;
  for (let i = 0; v && i < 14; i++) {
    if (isA(v, CONTAINER)) return v;
    v = safe(() => v.superview(), null);
  }
  return null;
}

// Tile or anchor control that holds a view; false inside a round button.
function ownerOf(view, hash) {
  if (owners.has(hash)) return owners.get(hash);
  let v = view, found = null;
  for (let i = 0; v && i < 14; i++) {
    const name = nameOf(v, v.hash());
    if (BUTTON.test(name)) { found = false; break; }
    if (isA(v, CONTAINER)) { found = v; break; }
    if (!found && ANCHORS.some((a) => isA(v, a))) found = v;
    v = safe(() => v.superview(), null);
  }
  if (found !== null) owners.set(hash, found);
  return found;
}

// A new glass renderer on a prepared module: hide it directly, no tree walk.
function onGlass(view) {
  if (view.isHidden()) return;
  const owner = ownerOf(view, view.hash());
  if (!owner) return;
  const key = owner.hash();
  if (blurs.has(key)) {
    const all = viewsOf(view);
    const b = view.bounds(), o = owner.bounds();
    if (b[2] >= o[2] * 0.85 && b[3] >= o[3] * 0.85 && !hasContent(all, 0)) {
      change(view, "isHidden", "setHidden_", true);
      hidden.set(view.hash(), { view, tile: key });
      return;
    }
  }
  queue(owner, 0.01, true);
}

function discover() {
  const list = [];
  if (cls(CONTAINER)) (views(CONTAINER) || []).forEach((v) => list.push(v));
  ANCHORS.forEach((a) => {
    if (cls(a)) (views(a) || []).forEach((v) => { if (!tileOf(v)) list.push(v); });
  });
  return list;
}

const visible = (v) => safe(() => { const w = v.window(); return !!w && !w.isHidden(); }, true);

// all: every module, also hidden ones, so they are ready before the first swipe.
function sweep(all) {
  if (!active()) return;
  let i = 0; // spread over several main-queue turns
  discover().forEach((v) => queue(v, 0.01 + 0.012 * i++, all));
}

// Safety net: one visible module per tick, never a burst.
let turn = 0;
function checkOne() {
  if (!active()) return;
  const list = discover().filter(visible);
  if (list.length) queue(list[turn++ % list.length], 0.01, true);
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
      if (hooking() && isA(self, CONTAINER)) queue(self, 0.01);
    });
    hook(CONTAINER, "layoutSubviews", (self, orig) => {
      orig();
      if (hooking() && isA(self, CONTAINER)) queue(self);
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
      if (writing || !hooking() || !P.ios18Blur || !isGlass(effect)) return;
      safe(() => {
        if (!managed.has(self.hash()) && !tileOf(self)) return;
        if (!ours.has(self.hash())) swapGlass(self, effect);
      }, null, "setEffect hook");
    });
  }
  ["setHighlighted:", "setSelected:"].forEach((sel) => {
    if (!safe(() => cls(LOOSE).instancesRespondToSelector_(sel), false)) return;
    hook(LOOSE, sel, (self, orig, value) => {
      orig(value);
      if (hooking() && isA(self, LOOSE)) queue(tileOf(self) || self, 0.05, true);
    });
  });
}

function refresh() {
  const before = P.ios18Blur;
  readPrefs();
  rollback(active() && P.ios18Blur);
  owners.clear();
  if (before !== P.ios18Blur) Object.keys(logged).forEach((k) => delete logged[k]);
  installHooks();
  sweep(true);
}

installHooks();
once("start", "start: enabled=" + P.enabled + " ios18Blur=" + P.ios18Blur + " hook=" + P.hook +
     " large=" + P.largeRadius);
sweep(true);
// With hooks: one module every 2 s. Without: look for size changes twice a second.
let ticks = 0;
every(0.5, () => {
  if (!P.hook) sweep(false);
  if (++ticks % 4 === 0) { sweep(false); checkOne(); }
});
onPrefs(refresh);
onSwitch((value) => { on = value; refresh(); });
