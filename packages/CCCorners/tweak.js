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
  "continuous", "clip", "glass", "ios18Blur", "material", "debug", "bgBlurEnabled", "bgBlurStyle", "bgDim"];
let P = {};
let on = true;
let writing = false; // true while we call setEffect_ ourselves

// Switches may arrive as true/false or 1/0 (also as text).
const SWITCHES = { enabled: true, continuous: true, clip: true, glass: true,
  ios18Blur: false, debug: false, bgBlurEnabled: false };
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

// Every line is printed once, and only with Debug log on.
function once(key, text) {
  if (!P.debug || logged[key]) return;
  const d = pref("debug"); // the switch as it is now
  if (!(d === true || d === 1 || d === "1" || d === "true")) return;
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

// Sliders: one shape only. Full-height layers get the tile's radius; the partial fill is
// square and the tile clips it, so its bottom edge cannot differ at any value.
const sliders = new Map(); // slider view hash -> { items, x, height }
const inSlider = new Map(); // content view hash -> the slider's cache

function setConfig(view, r) {
  if (!P.glass) return;
  const R = cls("UICornerRadius"), C = cls("UICornerConfiguration");
  if (!R || !C) return;
  safe(() => {
    const key = view.hash() + ":setCornerConfiguration_";
    const rec = undo.get(key);
    if (rec && rec.r === r) return;
    change(view, "cornerConfiguration", "setCornerConfiguration_",
      C.configurationWithUniformRadius_(R.fixedRadius_(r)));
    if (undo.has(key)) undo.get(key).r = r;
  }, null, "glass shape");
}

// Every full-width view and plain layer of a slider.
function sliderItems(all, w) {
  const items = [];
  all.forEach((n) => {
    if (n.w < w * 0.85 || n.w > w * 1.15 || ours.has(safe(() => n.view.hash(), 0))) return;
    items.push({ view: n.view, layer: n.layer, name: n.name });
    n.plain.forEach((l) => safe(() => {
      if (l.bounds()[2] >= w * 0.85) items.push({ view: null, layer: l, name: "layer" });
    }));
  });
  return items;
}

function shapeSlider(items, height, x) {
  items.forEach((it) => safe(() => {
    const full = it.layer.bounds()[3] >= height * 0.98;
    const r = full ? x.r : 0;
    // Still as we left it? Then only read.
    if (it.full === full && it.r === r && it.layer.cornerRadius() === r &&
        it.layer.cornerCurve() === curveFor(x.pct) && (!full || it.layer.masksToBounds())) {
      const m = full && it.layer.mask();
      if (!m || m.cornerRadius() === r) return;
    }
    it.full = full; it.r = r;
    change(it.layer, "cornerCurve", "setCornerCurve_", curveFor(x.pct));
    change(it.layer, "cornerRadius", "setCornerRadius_", r);
    if (full) change(it.layer, "masksToBounds", "setMasksToBounds_", true);
    if (it.view) setConfig(it.view, r);
    const mask = it.layer.mask(); // reshaped, never removed
    if (mask && full) {
      change(mask, "cornerCurve", "setCornerCurve_", curveFor(x.pct));
      change(mask, "cornerRadius", "setCornerRadius_", r);
      once("mask:" + it.name, "ok slider mask on " + it.name);
    }
  }, null, "slider"));
}

// The slider moves its fill in its own layout, which leaves the tile's size as it was.
function onSliderLayout(view) {
  const key = view.hash();
  const b = view.bounds(), w = b[2], h = b[3];
  if (!(w > 1 && h / w >= 1.6)) return; // vertical CC sliders only
  let c = sliders.get(key) || inSlider.get(key);
  if (!c || c.height !== h) {
    c = { items: sliderItems(viewsOf(view), w), height: h, x: radiusFor("slider", w, h) };
    sliders.set(key, c);
    c.items.forEach((it) => { if (it.view) inSlider.set(it.view.hash(), c); });
    if (P.debug) once("slider", "ok slider layers: " + c.items.map((i) => i.name).join(","));
  }
  shapeSlider(c.items, c.height, c.x);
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
    glassSeen.delete(key); // its next layout must be looked at again
  });
}

// ---------- background blur: ONE view in the Control Center window ----------
// It only adds its own view and never edits stock or other tweaks' backgrounds.
// The window hides it together with Control Center, so closed or screen off costs nothing.
const BG_STYLES = [16, 17, 18, 2]; // ultra thin / thin / regular (dark materials) / dark
let backdrop = null;               // { view, win, style, dim }
const wantBackdrop = () => active() && P.bgBlurEnabled;
const bgStyle = () => BG_STYLES[Math.min(3, Math.max(0, Math.round(P.bgBlurStyle || 0)))];

// Swipe progress. Only alpha changes (it also scales bgDim); nothing is recreated.
// Source 1: a progress method of the CC controller, if this iOS has one. [VERIFY]
// Source 2: module opacity, read ONLY while a transition runs.
// With neither, the layer stays static: there is no timed fade.
const PROGRESS_SELECTORS = ["revealWithProgress:", "setRevealPercentage:"]; // take one number
const PROBE_ONLY = ["setPresentationState:", "setTransitionProgress:", "setPresentationProgress:",
  "updatePresentationWithLocation:translation:velocity:"]; // only reported in the log
let generation = 0;          // bumping it stops the sampler
let running = null;          // ends the current measurement
const progress = { exact: false, sampled: false, misses: 0 };
const gone = () => progress.misses >= 3; // opens in a row without a usable value
let mainController = 0, lastStop = 0;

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

function stopSampling() { generation++; const end = running; running = null; if (end) { lastStop = Date.now(); end(); } }

const STEP_MOVING = 0.07, STEP_STILL = 0.15; // seconds between reads
// why: "open", "close" (controller), "window" (unhidden) or "gesture" (finger moving).
function sample(why) {
  if (!backdrop) return;
  const opening = why === "open" || why === "window";
  if (why !== "gesture") backdrop.closed = false;
  if (progress.exact || gone()) { // no reading: plain on and off with the signals
    if (opening) setProgress(1);
    else if (why === "close") setProgress(0);
    return;
  }
  stopSampling();
  const mine = ++generation;
  if (opening) backdrop.chain = null; // a close or a gesture reuses the opening's chain
  const layers = backdrop.chain || safe(() => {
    const list = [], stop = backdrop.host.hash();
    for (let v = backdrop.tile; v && list.length < 12 && v.hash() !== stop; v = v.superview()) list.push(v.layer());
    return list;
  }, [], "bg chain");
  backdrop.chain = layers.length ? layers : null;
  if (opening && !progress.sampled) setProgress(1); // nothing proven yet: do not leave it invisible
  let n = 0, last = -1, still = 0, time = 0, between = false, low = 1, high = 0;
  running = () => {
    if (between) { progress.sampled = true; progress.misses = 0; }
    else if (n < 5) return; // cut short by the next signal: tells nothing
    else if (opening && high <= 0.02) progress.misses++;
    if (P.debug) once("bg:" + why + ":" + between, "background " + (between ? "follows swipe (" : "no in-between value (") +
         why + ") module opacity " + low.toFixed(2) + ".." + high.toFixed(2) + " in " + n + " samples");
  };
  const step = () => {
    if (mine !== generation || !backdrop || !hooking()) return;
    safe(() => {
      let p = layers.length ? 1 : NaN;
      for (let i = 0; i < layers.length && p > 0.001; i++)
        p *= (layers[i].presentationLayer() || layers[i]).opacity();
      if (p !== p) return stopSampling();
      n++; low = Math.min(low, p); high = Math.max(high, p);
      if (p > 0.02 && p < 0.98) between = true;
      if (between || progress.sampled || why === "close") setProgress(p);
      const same = Math.abs(p - last) < 0.015;
      still = same ? still + 1 : 0;
      last = p;
      // Closing and already invisible: done. Opening at 0: the animation may not have begun.
      const done = p <= 0.02 ? why === "close" || time >= 4 : p >= 0.98 && still >= 5;
      if (done || time >= 12) return stopSampling();
      const wait = still >= 3 ? STEP_STILL : STEP_MOVING;
      time += wait;
      after(wait, step);
    }, null, "bg sample");
  };
  step();
}

// A finger is moving or the controller changed state: start reading unless already doing so.
function wake() {
  if (!backdrop || backdrop.closed || running || Date.now() - lastStop < 100) return;
  sample("gesture");
}

// Once: hook a known progress method if the controller has it, and report what exists.
let probed = false;
function probeController(controller) {
  if (probed || !controller) return;
  probed = true;
  safe(() => {
    const list = [controller].concat(controller.childViewControllers() || []);
    list.forEach((vc) => {
      const name = nameOf(vc, vc.hash());
      const has = PROGRESS_SELECTORS.concat(PROBE_ONLY).filter((sel) => vc.respondsToSelector_(sel));
      once("probe:" + name, "background probe " + name + ": " + (has.join(" ") || "no known progress method"));
      if (name === "CCUIMainViewController") mainController = vc.hash();
      // Both were reported by the probe on iOS 27. They only wake the reader; arguments pass unchanged.
      if (has.indexOf("updatePresentationWithLocation:translation:velocity:") >= 0) {
        hook(name, "updatePresentationWithLocation:translation:velocity:", (self, orig, ...args) => {
          orig(...args);
          if (hooking()) safe(wake, null, "bg gesture");
        });
      }
      if (has.indexOf("setPresentationState:") >= 0) {
        hook(name, "setPresentationState:", (self, orig, state) => {
          orig(state);
          if (!hooking()) return;
          if (P.debug) once("state:" + state, "background presentation state " + state);
          safe(wake, null, "bg state");
        });
      }
      has.filter((sel) => PROGRESS_SELECTORS.indexOf(sel) >= 0).forEach((sel) => {
        hook(name, sel, (self, orig, value) => {
          orig(value);
          if (!backdrop || !hooking() || !(value >= 0 && value <= 1)) return;
          if (!progress.exact && value > 0.02 && value < 0.98) {
            progress.exact = true;
            stopSampling();
            once("bg:exact", "ok background follows swipe via " + name + " " + sel);
          }
          if (progress.exact) safe(() => setProgress(value), null, "bg progress");
        });
      });
    });
  }, null, "bg probe");
}

let transitionsHooked = false;
function hookTransitions() {
  if (transitionsHooked) return;
  transitionsHooked = true;
  // Only the root controller of the Control Center window: paging and modules are ignored.
  [["viewWillAppear:", "open"], ["viewWillDisappear:", "close"]].forEach(([sel, why]) => {
    hook("UIViewController", sel, (self, orig, animated) => {
      orig(animated);
      if (!backdrop || !hooking()) return;
      const key = self.hash();
      if (key === backdrop.vc || key === mainController) safe(() => sample(why), null, "bg controller");
    });
  });
  hook("UIWindow", "setHidden:", (self, orig, value) => {
    orig(value);
    if (!backdrop || !hooking() || self.hash() !== backdrop.win) return;
    safe(() => {
      if (!value) { backdrop.closed = false; if (!running) sample("window"); return; }
      backdrop.closed = true;
      stopSampling();
      setProgress(0); // closed: nothing may stay visible
    }, null, "bg window");
  });
}

function removeBackdrop() {
  stopSampling();
  if (!backdrop) return;
  safe(() => backdrop.view.setAlpha_(0), null, "bg clear");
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
  let place = { host: win, index: 0, above: "window" };
  for (let i = chain.length - 1; i > 0; i--) {
    const subs = chain[i].subviews() || [], child = chain[i - 1].hash();
    for (let j = 0; j < subs.length && subs[j].hash() !== child; j++) {
      const b = subs[j].bounds();
      if (/MaterialView/.test(nameOf(subs[j], subs[j].hash())) &&
          b[2] >= size[2] * 0.95 && b[3] >= size[3] * 0.95)
        place = { host: chain[i], index: j + 1, above: nameOf(subs[j], subs[j].hash()) };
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
    // A layer that is alive in an open Control Center stays where it is.
    if (backdrop && safe(() => backdrop.view.window(), null)) return;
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
    const controller = safe(() => win.rootViewController(), null);
    backdrop = { view, win: key, style: bgStyle(), dim: -1, shown: 1, closed: false, tile, host: place.host,
      vc: safe(() => controller.hash(), 0) };
    paintBackdrop();
    hookTransitions();
    probeController(controller);
    once("bg", "ok background above " + place.above + " in " + winName);
  }, null, "background");
}

// After a settings change or the on/off switch.
function syncBackdrop() {
  if (!wantBackdrop()) { removeBackdrop(); return; }
  if (!backdrop) return;       // the sweep below creates it
  ours.add(safe(() => backdrop.view.hash(), 0));
  safe(paintBackdrop, null, "background paint");
  stopSampling();
  hookTransitions();
  safe(() => setProgress(backdrop.closed ? 0 : 1), null, "bg reset");
}

// ---------- one pass over one module (views only, no full layer walk) ----------
// Walk LAYERS: UIKit keeps glass renderers that -subviews does not list.
function collect(layer, depth, parent, out, steps, above) {
  if (!layer || out.length >= 250 || depth > 14 || ++steps.n > 700) return;
  const owner = safe(() => layer.delegate(), null);
  let node = parent, own = null;
  if (!owner && above) above.plain.push(layer); // a sublayer without a view
  if (owner && isA(owner, "UIView")) {
    const hash = safe(() => owner.hash(), null);
    if (hash === null || ours.has(hash)) return;
    const name = nameOf(owner, hash);
    const b = safe(() => owner.bounds(), [0, 0, 0, 0]);
    node = { view: owner, name, depth, w: b[2], h: b[3],
             isEffect: /VisualEffectView$/.test(name) || isA(owner, "UIVisualEffectView"),
             parentIsEffect: !!(parent && parent.isEffect), parent: parent && parent.view,
             inButton: !!(parent && parent.inButton) || BUTTON.test(name), layer, plain: [] };
    own = node;
    out.push(node);
    depth++;
  }
  (safe(() => layer.sublayers(), []) || []).forEach((l) => collect(l, depth, node, out, steps, own));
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
      n.plain.forEach((l) => safe(() => {
        const s = l.bounds();
        if (s[2] >= w * 0.85 && s[3] >= h * 0.85) roundLayer(l, base);
      }));
    } else if (!player && small(n) && /Button|Toggle/i.test(n.name)) {
      roundView(n.view, radiusFor("button", n.w, n.h));
    }
  });

  if (kind === "slider") { sliders.clear(); inSlider.clear(); shapeSlider(sliderItems(all, w), h, base); }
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

  if (P.debug) {
    const size = m.kind + " " + Math.round(m.w) + "x" + Math.round(m.h);
    const stats = " swapped=" + swapped + " hidden=" + plates + " base=" + (base ? 1 : 0) + " material=" + material;
    if (swapped || plates || base) once("ok:" + size, "ok " + size + stats);
    else once("bad:" + size, "NO BLUR: " + size + stats + " effects=" + (effects.join(",") || "-") +
         " views: " + Array.from(new Set(all.map((n) => n.name))).join(","));
  }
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
  if (P.debug) {
    once("panel:" + cards.length + ":" + Math.round(root.bounds()[3]), "panel cards=" + cards.length +
         " blur=" + covered + " swapped=" + swapped + " hidden=" + hiddenCount +
         (covered === targets.length ? "" : " views: " + Array.from(new Set(all.map((n) => n.name))).join(",")));
  }
}

// ---------- scheduling: one queued pass per module, no repeated work ----------
const sizeOf = (b) => Math.round(b[2]) + "x" + Math.round(b[3]);
const GAP = 300; // ms between two walks of the same module
const isBig = (b) => b[2] > 200 && b[3] > 300; // expanded module
let inPass = false;

// force = false: walk only a new module or one that changed its size.
function queue(view, delay, force, key) {
  if (!active() || !view) return;
  if (key === undefined) key = view.hash();
  let m = modules.get(key);
  if (!m) { m = { view, queued: false, late: false, size: "", last: 0, big: false }; modules.set(key, m); }
  const now = safe(() => view.bounds(), null);
  if (!now) return;
  // Expanding or collapsing: walk inside this very layout, so stock glass is never drawn.
  if (m.size && isBig(now) !== m.big) { if (!inPass) pass(m); return; }
  if (m.queued) return;
  if (!force && m.size === sizeOf(now)) return;
  m.queued = true;
  // A stretching slider or a growing panel gets one walk per GAP, not one per frame.
  const wait = Math.max(delay || 0.01, (GAP - (Date.now() - m.last)) / 1000);
  after(wait, () => { m.queued = false; if (active()) pass(m); });
}

function pass(m) {
  inPass = true;
  safe(() => {
    const b = m.view.bounds();
    m.size = sizeOf(b);
    m.big = isBig(b);
    m.last = Date.now();
    apply(m.view);
    // An expanded panel fills in after it has grown: one more pass.
    if (m.big && !m.late) {
      m.late = true;
      after(0.35, () => { m.late = false; if (active()) safe(() => apply(m.view), null, "panel"); });
    }
  }, null, "apply");
  inPass = false;
}

// Tile or anchor control that holds a view; false inside a round button, null outside.
// Cached, also the "outside" answer, so system glass elsewhere costs one hash() call.
function ownerOf(view, hash) {
  const hit = owners.get(hash);
  if (hit && (hit.owner !== null || Date.now() < hit.until)) return hit.owner;
  let v = view, top = view, found = null;
  const passed = [];
  for (let i = 0; v && i < 14; i++) {
    const h = i ? v.hash() : hash;
    const seen = i && owners.get(h);
    if (seen && seen.owner === null && Date.now() < seen.until) { top = null; break; }
    passed.push(h);
    const name = nameOf(v, h);
    if (BUTTON.test(name)) { found = false; break; }
    if (isA(v, CONTAINER)) { found = v; break; }
    if (!found && ANCHORS.some((a) => isA(v, a))) found = v;
    top = v;
    v = safe(() => v.superview(), null);
  }
  // Not yet in a window: ask again next time.
  if (found === null && top && !isA(top, "UIWindow")) return null;
  if (owners.size > 1500) owners.clear();
  const entry = { owner: found, until: Date.now() + 30000 };
  owners.set(hash, entry);
  if (found === null) passed.forEach((h) => owners.set(h, entry));
  return found;
}

// Glass appearing in an expanded panel: replace it now, before it is drawn.
// Only the renderer's own small subtree is read; the panel pass follows.
function hideInPanel(view, key, owner, b, o) {
  if (!cls("UIBlurEffect") || !cls("UIVisualEffectView") || hasContent(viewsOf(view), 0)) return;
  const tile = owner.hash(), id = "panel:" + tile;
  // A card-sized shape gets its blur at once. A panel-wide one is covered by panel().
  if (b[2] < o[2] * 0.85 && b[2] >= 100 && b[3] >= 55) {
    const host = view.superview();
    if (!host) return;
    const r = view.layer().cornerRadius() || (b[2] / b[3] >= 1.8 ? b[3] / 2 : 32);
    if (!ownBlur(host.hash(), host, view.frame(), { r, pct: 50 }, id)) return;
  }
  change(view, "isHidden", "setHidden_", true);
  hidden.set(key, { view, tile: id });
  queue(owner, 0.01, true);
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
  if (!(b[2] > 1 && b[3] > 1)) return;
  const o = owner.bounds();
  if (isBig(o)) { hideInPanel(view, key, owner, b, o); return; }
  if (glassSeen.get(key) === size) return; // already decided for this size
  glassSeen.set(key, size);
  const tile = owner.hash();
  if (blurs.has(tile)) { // prepared module: hide directly, no module walk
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
const hooking = active; // hooks are built in, there is no switch for them
function installHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  if (cls(CONTAINER)) {
    // isA: a hook on an inherited method may also see other views.
    hook(CONTAINER, "didMoveToWindow", (self, orig) => {
      orig();
      if (!hooking()) return;
      const key = self.hash();
      if (modules.has(key) || isA(self, CONTAINER)) {
        ensureBackdrop(self); // cheap when already there; returns at once if switched off
        queue(self, 0.01, false, key);
      }
    });
    hook(CONTAINER, "layoutSubviews", (self, orig) => {
      orig();
      if (!hooking()) return;
      const key = self.hash();
      if (modules.has(key) || isA(self, CONTAINER)) queue(self, 0, false, key);
    });
  }
  ["CCUIContinuousSliderView", "_CCUIBaseSliderContentView"].forEach((name) => {
    if (!cls(name)) return;
    hook(name, "layoutSubviews", (self, orig) => {
      orig();
      if (hooking()) safe(() => onSliderLayout(self), null, "slider hook");
    });
  });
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

// Events do the work; the timer is a rare safety net.
// jinsb itself rests timers while the display is off.
let timerStarted = false;
function installTimer() {
  if (timerStarted) return;
  timerStarted = true;
  every(30, () => sweep(false));
}

function refresh() {
  const before = P.ios18Blur;
  readPrefs();
  rollback(active() && P.ios18Blur);
  owners.clear(); glassSeen.clear(); stateSeen.clear(); sliders.clear(); inSlider.clear();
  once("start", "start: debug on, background=" + P.bgBlurEnabled);
  syncBackdrop();
  if (before !== P.ios18Blur) Object.keys(logged).forEach((k) => delete logged[k]);
  installHooks();
  installTimer();
  sweep(true);
}

installHooks();
once("start", "start: enabled=" + P.enabled + " ios18Blur=" + P.ios18Blur +
     " large=" + P.largeRadius);
sweep(true);
installTimer();
onPrefs(refresh);
onSwitch((value) => { on = value; refresh(); });
