// @ts-check
/**
 * The design layer: the live background, page arrival, the sliding markers, charts that
 * fill as they scroll into view, the loading bar, and the pointer's small responses.
 *
 * The three inputs that make the background live are the pointer, a click (a ring) and
 * the scroll position; the theme and the mode are the other two inputs the shader takes,
 * so switching theme or mode repaints it rather than swapping a picture.
 *
 * Fallbacks, both required by the design:
 *   - prefers-reduced-motion: no animation at all, and one still frame of the background.
 *   - no WebGL (or a lost context): a flat ground colour, and every page still works.
 * Nothing here is needed for the interface to function: each entry point checks its own
 * support and returns quietly.
 */

const reduceMotion = typeof matchMedia === "function" ? matchMedia("(prefers-reduced-motion: reduce)") : null;

/** @returns {boolean} */
function motionOff() {
  return reduceMotion !== null && reduceMotion.matches;
}

/* --------------------------------------------------------------------------- */
/* Loading bar                                                                   */
/* --------------------------------------------------------------------------- */

/** @type {HTMLElement | null} */
let loadBar = null;

/** Run the bar across the top of the window: every page change, and the first paint. */
export function runLoadBar() {
  if (motionOff()) return;
  if (loadBar === null) {
    const bar = document.createElement("div");
    bar.id = "fx-load";
    bar.setAttribute("aria-hidden", "true");
    const fill = document.createElement("i");
    bar.appendChild(fill);
    document.body.appendChild(bar);
    loadBar = bar;
  }
  loadBar.classList.remove("run");
  void loadBar.offsetWidth;
  loadBar.classList.add("run");
}

/* --------------------------------------------------------------------------- */
/* Page arrival and count-up                                                     */
/* --------------------------------------------------------------------------- */

/**
 * @param {HTMLElement} main
 * @returns {void}
 */
export function pageEnter(main) {
  if (motionOff()) return;
  main.classList.remove("enter");
  void main.offsetWidth;
  const children = Array.from(main.children);
  children.forEach((child, index) => {
    if (child instanceof HTMLElement) child.style.setProperty("--i", String(index));
  });
  main.querySelectorAll(".tile").forEach((tile, index) => {
    if (tile instanceof HTMLElement) tile.style.setProperty("--j", String(index));
  });
  main.classList.add("enter");
  countUp(main);
  window.setTimeout(() => main.classList.remove("enter"), 1300);
}

/**
 * The figures count up from zero to the value the server sent, then settle on exactly
 * that string. The number counted is the API's own text, so the end state cannot differ
 * from the payload.
 * @param {HTMLElement} main
 */
function countUp(main) {
  if (motionOff()) return;
  main.querySelectorAll(".t-v").forEach((element) => {
    const final = element.textContent ?? "";
    const match = /^([\d,]+(?:\.\d+)?)(.*)$/.exec(final);
    if (match === null || element instanceof HTMLElement === false) return;
    const target = Number.parseFloat((match[1] ?? "0").replace(/,/g, ""));
    const suffix = match[2] ?? "";
    const decimals = ((match[1] ?? "").split(".")[1] ?? "").length;
    if (!Number.isFinite(target) || element instanceof HTMLElement === false) return;
    const started = performance.now();
    const step = (/** @type {number} */ now) => {
      if (!element.isConnected) return;
      const progress = Math.min(1, (now - started) / 700);
      const eased = 1 - Math.pow(1 - progress, 3);
      element.textContent =
        (target * eased).toLocaleString("en-GB", {
          minimumFractionDigits: decimals,
          maximumFractionDigits: decimals,
        }) + suffix;
      if (progress < 1) requestAnimationFrame(step);
      else element.textContent = final;
    };
    requestAnimationFrame(step);
  });
}

/* --------------------------------------------------------------------------- */
/* Sliding markers                                                               */
/* --------------------------------------------------------------------------- */

/** @type {Record<string, { x: number, y: number, w: number, h: number, g: string } | undefined>} */
const markerMemory = {};

/**
 * One observer per box, watching the current item's own size (FEAT-R, item 8).
 *
 * The theme's fonts arrive after the first paint and change the width of the word beside the icon,
 * so a marker placed on the first frame can sit up to 21px off its item until the next page change
 * (the mock-up measured exactly that). Following the item's size rather than guessing at a timeout
 * fixes it for every theme at once, and for any later change of the label.
 * @type {WeakMap<HTMLElement, ResizeObserver>}
 */
const markerFollowers = new WeakMap();

/** The item each box's observer is currently watching, so the same one is not re-observed. @type {WeakMap<HTMLElement, HTMLElement>} */
const markerWatched = new WeakMap();

/**
 * @param {HTMLElement} box
 * @param {string} slot
 * @param {string} group
 */
function followCurrentSize(box, slot, group) {
  if (typeof ResizeObserver !== "function") return;
  const current = box.querySelector(CURRENT_ITEM);
  if (!(current instanceof HTMLElement)) return;
  let watcher = markerFollowers.get(box);
  if (watcher === undefined) {
    watcher = new ResizeObserver(() => {
      const now = box.querySelector(CURRENT_ITEM);
      if (!(now instanceof HTMLElement)) return;
      // Observing an element reports its size once, so this callback can arrive with the marker
      // already in place. Only a size that disagrees with the marker is a reason to move it, and
      // that guard is what stops the observer and the placement calling each other for ever.
      const remembered = markerMemory[slot];
      if (remembered !== undefined && now.offsetLeft === remembered.x && now.offsetTop === remembered.y && now.offsetWidth === remembered.w && now.offsetHeight === remembered.h) {
        return;
      }
      slideMarker(box, slot, group);
    });
    markerFollowers.set(box, watcher);
  }
  // A new current item is a new thing to follow; the same one is already being followed.
  if (markerWatched.get(box) === current) return;
  watcher.disconnect();
  markerWatched.set(box, current);
  watcher.observe(current);
}

/**
 * The item a marker belongs to: the list's own current entry, never a nested one. The menu now holds
 * a nested list of a pod's pages, and those links are marked `aria-current="true"` for the reader -
 * a marker that took one of them would leave the top-level entry that says where you are unmarked.
 */
const CURRENT_ITEM = "[aria-current]:not(.subnav a)";

/**
 * One marker glides from where it was to the current item. Used for the menu and for
 * the Pull requests tabs, remembered separately.
 * @param {HTMLElement | null} box
 * @param {string} slot
 * @param {string} group  the tab set, so a marker never glides across two different lists
 */
export function slideMarker(box, slot, group) {
  if (box === null) return;
  const current = box.querySelector(CURRENT_ITEM);
  if (!(current instanceof HTMLElement)) return;

  let marker = /** @type {HTMLElement | null} */ (box.querySelector(":scope > .fx-ind"));
  if (marker === null) {
    marker = document.createElement("i");
    marker.className = "fx-ind";
    marker.setAttribute("aria-hidden", "true");
    box.appendChild(marker);
  }

  const to = {
    x: current.offsetLeft,
    y: current.offsetTop,
    w: current.offsetWidth,
    h: current.offsetHeight,
    g: group,
  };
  const remembered = markerMemory[slot];
  const from = remembered !== undefined && remembered.g === group ? remembered : to;

  const put = (/** @type {{x: number, y: number, w: number, h: number}} */ point) => {
    marker.style.setProperty("--ix", `${point.x}px`);
    marker.style.setProperty("--iy", `${point.y}px`);
    marker.style.setProperty("--iw", `${point.w}px`);
    marker.style.setProperty("--ih", `${point.h}px`);
  };

  put(from);
  if ((from.x !== to.x || from.y !== to.y) && !motionOff()) {
    marker.classList.remove("go");
    void marker.offsetWidth;
    marker.classList.add("go");
  }
  put(to);
  markerMemory[slot] = to;
  followCurrentSize(box, slot, group);
}

/* --------------------------------------------------------------------------- */
/* Charts fill as they scroll into view                                          */
/* --------------------------------------------------------------------------- */

/** @type {IntersectionObserver | null} */
let observer = null;

/**
 * @param {HTMLElement} main
 * @param {HTMLElement} [root]
 */
export function observeCharts(main, root) {
  if (motionOff() || typeof IntersectionObserver !== "function") return;

  if (observer !== null) observer.disconnect();
  observer = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        entry.target.classList.remove("fx-wait");
        entry.target.classList.add("fx-go");
        observer?.unobserve(entry.target);
      }
    },
    { root, threshold: 0.15 },
  );

  main.querySelectorAll(".chart, .stackbar, .heat, .spark, td > .bar").forEach((element) => {
    if (!(element instanceof HTMLElement)) return;
    Array.from(element.children).forEach((child, index) => {
      if (child instanceof HTMLElement) child.style.setProperty("--k", String(index));
    });
    element.classList.add("fx-wait");
    observer?.observe(element);
  });
}

/* --------------------------------------------------------------------------- */
/* Pointer: the light that follows it, the tilt, the sparks, the ring            */
/* --------------------------------------------------------------------------- */

/** @type {{ spark: boolean, ring: boolean, tilt: boolean }} */
const FLAIR = { spark: true, ring: true, tilt: false };

/**
 * Which theme reacts how. The reference read this from a theme data file that is not in
 * this repo; the CSS decides it instead: Riso and Ember carry button sparks (Riso's
 * .fx-spark is redrawn as pixel squares), and only Tide tilts its tiles (its tile rule
 * reads --rx/--ry). The ring is Ember's.
 * @param {string} variant
 */
export function applyFlair(variant) {
  FLAIR.spark = variant !== "tide";
  FLAIR.ring = variant === "ember";
  FLAIR.tilt = variant === "tide";
}

/** Wire the pointer once: light position on cards, tiles and the side panel. */
export function wirePointer() {
  if (motionOff()) return;

  /** @type {HTMLElement | null} */
  let lit = null;
  document.addEventListener(
    "pointermove",
    (/** @type {PointerEvent} */ event) => {
      const target = event.target instanceof Element ? event.target.closest(".card, .tile, .side") : null;
      const next = target instanceof HTMLElement ? target : null;
      if (lit !== null && lit !== next) {
        lit.style.removeProperty("--mx");
        lit.style.removeProperty("--my");
        lit.style.removeProperty("--rx");
        lit.style.removeProperty("--ry");
      }
      lit = next;
      if (next === null) return;
      const rect = next.getBoundingClientRect();
      const x = event.clientX - rect.left + next.scrollLeft;
      const y = event.clientY - rect.top + next.scrollTop;
      next.style.setProperty("--mx", `${x}px`);
      next.style.setProperty("--my", `${y}px`);
      if (FLAIR.tilt && next.classList.contains("tile") && rect.width > 0 && rect.height > 0) {
        next.style.setProperty("--ry", `${((x / rect.width - 0.5) * 9).toFixed(2)}deg`);
        next.style.setProperty("--rx", `${((0.5 - y / rect.height) * 9).toFixed(2)}deg`);
      }
    },
    { passive: true },
  );

  document.addEventListener(
    "pointerdown",
    (/** @type {PointerEvent} */ event) => {
      const onControl =
        event.target instanceof Element &&
        event.target.closest("button, .btn, .tile, #nav a, .tabs a") !== null;
      if (!onControl) return;

      if (FLAIR.spark) {
        const spark = document.createElement("span");
        spark.className = "fx-spark";
        spark.style.left = `${event.clientX}px`;
        spark.style.top = `${event.clientY}px`;
        for (let index = 0; index < 8; index += 1) {
          const shard = document.createElement("i");
          shard.style.setProperty("--a", `${index * 45}deg`);
          spark.appendChild(shard);
        }
        document.body.appendChild(spark);
        window.setTimeout(() => spark.remove(), 600);
      }

      if (FLAIR.ring) {
        const ring = document.createElement("span");
        ring.className = "fx-ring";
        ring.style.left = `${event.clientX}px`;
        ring.style.top = `${event.clientY}px`;
        document.body.appendChild(ring);
        window.setTimeout(() => ring.remove(), 650);
      }
    },
    { passive: true },
  );
}

/* --------------------------------------------------------------------------- */
/* The background                                                               */
/* --------------------------------------------------------------------------- */

const VERTEX = "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}";

/** The shared shader header: uniforms and the two noise helpers every theme uses. */
const HEADER =
  "precision highp float;uniform vec2 uRes;uniform float uTime;uniform vec2 uMouse;uniform vec3 uClick;" +
  "uniform float uTheme;uniform float uScroll;uniform float uPx;" +
  "float hash(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}" +
  "float noise(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);" +
  "return mix(mix(hash(i),hash(i+vec2(1.,0.)),f.x),mix(hash(i+vec2(0.,1.)),hash(i+vec2(1.,1.)),f.x),f.y);}" +
  "float fbm(vec2 p){float a=.5,s=0.;for(int i=0;i<4;i++){s+=a*noise(p);p=p*2.03+vec2(17.3,9.1);a*=.5;}return s;}\n";

/** @type {Record<string, string>} */
const FRAGMENT_CACHE = {};

/** @type {Record<string, string>} */
const THEME_VARIANT = { riso: "riso", ember: "ember", tide: "tide" };

/**
 * Fetch one theme's fragment shader. Same origin, so it is an asset request and never a
 * request off the origin.
 * @param {string} variant
 * @returns {Promise<string | null>}
 */
async function fragmentFor(variant) {
  const cached = FRAGMENT_CACHE[variant];
  if (cached !== undefined) return cached;
  try {
    const response = await fetch(`/app/shaders/${variant}.frag`, { credentials: "same-origin" });
    if (!response.ok) return null;
    const source = await response.text();
    FRAGMENT_CACHE[variant] = source;
    return source;
  } catch {
    return null;
  }
}

/** @type {{ gl: WebGLRenderingContext, canvas: HTMLCanvasElement, program: WebGLProgram | null, buffer: WebGLBuffer | null, teardown: () => void, theme: string, uniforms: Record<string, WebGLUniformLocation | null>, lost: boolean, raf: number, state: {mx:number,my:number,tx:number,ty:number,cx:number,cy:number,ct:number,theme:number,scroll:number,px:number} } | null} */
let background = null;

/**
 * Start the live background. Safe to call once; it is a no-op when the browser has no
 * WebGL, in which case html.no-gl gives the interface a flat ground colour.
 * @returns {Promise<void>}
 */
export async function startBackground() {
  if (background !== null) return;

  const canvas = document.createElement("canvas");
  canvas.id = "fx-bg";
  canvas.setAttribute("aria-hidden", "true");
  document.body.prepend(canvas);

  const gl = canvas.getContext("webgl", { antialias: false, alpha: false, powerPreference: "low-power" });
  if (!gl) {
    document.documentElement.classList.add("no-gl");
    return;
  }

  const state = { mx: 0.5, my: 0.6, tx: 0.5, ty: 0.6, cx: 0.5, cy: 0.5, ct: -99, theme: 1, scroll: 0, px: 1 };
  /** @type {(() => void)[]} */
  const removers = [];
  /**
   * @param {EventTarget} target
   * @param {string} type
   * @param {EventListenerOrEventListenerObject | ((event: any) => void)} listener
   * @param {AddEventListenerOptions | boolean} [options]
   */
  const listen = (target, type, listener, options) => {
    target.addEventListener(type, /** @type {EventListener} */ (listener), options);
    removers.push(() => target.removeEventListener(type, /** @type {EventListener} */ (listener), options));
  };
  background = {
    gl,
    canvas,
    program: null,
    buffer: null,
    teardown: () => removers.forEach((remove) => remove()),
    theme: "",
    uniforms: {},
    lost: false,
    raf: 0,
    state,
  };

  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    if (background !== null) background.lost = true;
    document.documentElement.classList.add("no-gl");
  });
  canvas.addEventListener("webglcontextrestored", () => window.location.reload());

  listen(window, "resize", () => {
    size();
    kick();
  });
  listen(
    window,
    "pointermove",
    (/** @type {PointerEvent} */ event) => {
      state.tx = event.clientX / window.innerWidth;
      state.ty = 1 - event.clientY / window.innerHeight;
    },
    { passive: true },
  );
  listen(
    window,
    "pointerdown",
    (/** @type {PointerEvent} */ event) => {
      state.cx = event.clientX / window.innerWidth;
      state.cy = 1 - event.clientY / window.innerHeight;
      state.ct = performance.now() / 1000;
      kick();
    },
    { passive: true },
  );
  listen(document, "visibilitychange", kick);
  // Leaving the page for good frees the GPU objects; a page kept for the back button keeps them.
  listen(window, "pagehide", (/** @type {PageTransitionEvent} */ event) => {
    if (!event.persisted) stopBackground();
  });

  /** @returns {boolean} */
  function size() {
    if (background === null) return false;
    const { gl: context, canvas: target } = background;
    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    const scale = dpr * 0.6;
    target.width = Math.max(2, Math.round(window.innerWidth * scale));
    target.height = Math.max(2, Math.round(window.innerHeight * scale));
    state.px = scale;
    context.viewport(0, 0, target.width, target.height);
    return true;
  }

  size();
  document.documentElement.dataset.background = "webgl";
  await paintBackground();
}

/**
 * Compile the active theme's shader and draw. Called on start and whenever the theme or
 * the mode changes.
 * @returns {Promise<void>}
 */
export async function paintBackground() {
  if (background === null) return;
  const variant = document.documentElement.dataset.variant ?? "riso";
  const source = await fragmentFor(variant in THEME_VARIANT ? variant : "riso");
  if (source === null) {
    document.documentElement.classList.add("no-gl");
    return;
  }
  if (!compile(source)) {
    document.documentElement.classList.add("no-gl");
    return;
  }
  background.theme = variant;
  background.state.theme = document.documentElement.dataset.theme === "light" ? 1 : 0;

  if (motionOff()) {
    // One still frame, and no loop: the background is a picture under this setting.
    if (background.raf !== 0) cancelAnimationFrame(background.raf);
    background.raf = 0;
    draw(performance.now(), 12);
    return;
  }
  kick();
}

/**
 * @param {string} fragmentSource
 * @returns {boolean}
 */
function compile(fragmentSource) {
  if (background === null) return false;
  const { gl } = background;

  // Every GPU object made here is deleted again, on every path: a theme switch compiles a
  // new program, and a program, two shaders and a buffer left behind each time would grow
  // for as long as the page stays open (AUD-22).
  const shader = (/** @type {number} */ type, /** @type {string} */ source) => {
    const created = gl.createShader(type);
    if (created === null) return null;
    gl.shaderSource(created, source);
    gl.compileShader(created);
    if (!gl.getShaderParameter(created, gl.COMPILE_STATUS)) {
      gl.deleteShader(created);
      return null;
    }
    return created;
  };

  const vertex = shader(gl.VERTEX_SHADER, VERTEX);
  const fragment = shader(gl.FRAGMENT_SHADER, HEADER + fragmentSource);
  if (vertex === null || fragment === null) {
    if (vertex !== null) gl.deleteShader(vertex);
    if (fragment !== null) gl.deleteShader(fragment);
    return false;
  }

  const program = gl.createProgram();
  if (program === null) {
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    return false;
  }
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.bindAttribLocation(program, 0, "p");
  gl.linkProgram(program);
  // A linked program keeps what it needs; the shaders themselves are not needed any more.
  gl.detachShader(program, vertex);
  gl.detachShader(program, fragment);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    return false;
  }

  // The triangle's buffer never changes, so it is made once and reused by every program.
  if (background.buffer === null) {
    background.buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, background.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  } else {
    gl.bindBuffer(gl.ARRAY_BUFFER, background.buffer);
  }
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.useProgram(program);

  // The program this one replaces is released only now that the new one is in use.
  if (background.program !== null) gl.deleteProgram(background.program);
  background.program = program;
  background.uniforms = {};
  for (const name of ["uRes", "uTime", "uMouse", "uClick", "uTheme", "uScroll", "uPx"]) {
    background.uniforms[name] = gl.getUniformLocation(program, name);
  }
  return true;
}

/**
 * Take the background down: stop the loop, delete the program and the buffer, remove the
 * listeners and the canvas. After this `startBackground` may be called again.
 */
export function stopBackground() {
  if (background === null) return;
  const { gl, canvas, program, buffer, raf, teardown } = background;
  if (raf !== 0) cancelAnimationFrame(raf);
  teardown();
  if (program !== null) gl.deleteProgram(program);
  if (buffer !== null) gl.deleteBuffer(buffer);
  canvas.remove();
  delete document.documentElement.dataset.background;
  background = null;
  startedAt = 0;
}

/** @type {number} */
let startedAt = 0;

/** @param {number} now @param {number} [fixedTime] */
function draw(now, fixedTime) {
  if (background === null || background.lost) return;
  const { gl, canvas, uniforms, state } = background;
  if (background.program === null) return;
  if (startedAt === 0) startedAt = now;

  const main = document.getElementById("main");
  const scroll = main instanceof HTMLElement ? main.scrollTop / 1000 : 0;
  const target = document.documentElement.dataset.theme === "light" ? 1 : 0;

  state.mx += (state.tx - state.mx) * 0.07;
  state.my += (state.ty - state.my) * 0.07;
  state.theme += (target - state.theme) * (motionOff() ? 1 : 0.08);
  state.scroll += (scroll - state.scroll) * 0.1;

  gl.uniform2f(uniforms.uRes ?? null, canvas.width, canvas.height);
  gl.uniform1f(uniforms.uTime ?? null, fixedTime ?? (now - startedAt) / 1000);
  gl.uniform2f(uniforms.uMouse ?? null, state.mx, state.my);
  gl.uniform3f(uniforms.uClick ?? null, state.cx, state.cy, motionOff() ? 99 : now / 1000 - state.ct);
  gl.uniform1f(uniforms.uTheme ?? null, state.theme);
  gl.uniform1f(uniforms.uScroll ?? null, state.scroll);
  gl.uniform1f(uniforms.uPx ?? null, state.px);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
}

function kick() {
  if (background === null || background.lost || background.program === null) return;
  if (background.raf !== 0 || motionOff()) return;
  background.raf = requestAnimationFrame(frame);
}

/** @param {number} now */
function frame(now) {
  if (background === null) return;
  background.raf = 0;
  draw(now);
  if (!motionOff() && !document.hidden) background.raf = requestAnimationFrame(frame);
}
