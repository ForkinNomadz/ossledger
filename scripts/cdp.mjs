/**
 * A small Chrome DevTools Protocol driver, for the M2u browser run.
 *
 * Deliberately dependency-free: Node 26 has a global WebSocket, so the harness can drive
 * a real Chrome with no puppeteer and nothing to install. What it offers is only what the
 * journeys need - navigate, evaluate, click, type, key, resize, emulate reduced motion,
 * screenshot, and collect console errors and every request the page made.
 *
 * The point of using a real browser: the design's claims (a page renders, a drawer opens
 * on Esc, a chart fills, no control is covered, no request leaves the origin) are claims
 * about a browser, and a JSDOM stand-in would be a second implementation to be wrong in.
 */

import { spawn } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * @typedef {{ level: string, text: string }} ConsoleEntry
 * @typedef {{ url: string, method: string, status: number | null, resource: string }} RequestEntry
 */

export class Session {
  /**
   * @param {string} wsUrl
   * @param {{ origin: string }} options
   */
  constructor(wsUrl, options) {
    this.wsUrl = wsUrl;
    this.origin = options.origin;
    /** @type {Map<number, { resolve: (value: any) => void, reject: (error: Error) => void }>} */
    this.pending = new Map();
    this.nextId = 1;
    /** @type {ConsoleEntry[]} */
    this.console = [];
    /** @type {RequestEntry[]} */
    this.requests = [];
    /** @type {{ method: string, params: Record<string, unknown> }[]} */
    this.queue = [];
    this.ready = false;
    /** Bumped on every navigation, so each `goto` is a real page load. */
    this.navCount = 0;
    this.ws = new WebSocket(wsUrl);
  }

  async open() {
    await new Promise((resolve, reject) => {
      this.ws.addEventListener("open", () => resolve(undefined), { once: true });
      this.ws.addEventListener("error", () => reject(new Error(`could not attach to ${this.wsUrl}`)), { once: true });
    });
    this.ws.addEventListener("message", (event) => {
      try {
        this.onMessage(event.data);
      } catch (error) {
        // A command in flight when the page navigated or its target closed: "Inspected target
        // navigated or closed". That is what a reload looks like from this side, and a reload is
        // something the journeys do on purpose. The pending waiter is rejected so the caller sees
        // a timeout with a readable label rather than an unhandled stack from a socket event.
        const text = error instanceof Error ? error.message : String(error);
        if (!/Inspected target navigated or closed|Target closed|Session closed/i.test(text)) throw error;
        for (const waiter of this.pending.values()) waiter.reject(new Error(text));
        this.pending.clear();
      }
    });
    this.ready = true;
    for (const item of this.queue.splice(0)) void this.send(item.method, item.params);

    await this.send("Runtime.enable");
    await this.send("Page.enable");
    await this.send("Log.enable");
    await this.send("Network.enable");
    await this.send("Network.setCacheDisabled", { cacheDisabled: true });
    return this;
  }

  /** @param {unknown} data */
  onMessage(data) {
    const message = JSON.parse(String(data));
    if (message.id !== undefined) {
      const waiter = this.pending.get(message.id);
      if (waiter === undefined) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(`${message.error.message}`));
      else waiter.resolve(message.result);
      return;
    }

    if (message.method === "Runtime.consoleAPICalled" && message.params.type === "error") {
      const text = (message.params.args ?? [])
        .map((/** @type {any} */ arg) => arg.value ?? arg.description ?? arg.type)
        .join(" ");
      this.console.push({ level: "error", text });
    }
    if (message.method === "Runtime.exceptionThrown") {
      const detail = message.params.exceptionDetails;
      this.console.push({ level: "error", text: detail?.exception?.description ?? detail?.text ?? "exception" });
    }
    if (message.method === "Log.entryAdded" && message.params.entry.level === "error") {
      this.console.push({ level: "error", text: message.params.entry.text });
    }
    if (message.method === "Network.requestWillBeSent") {
      this.requests.push({
        url: message.params.request.url,
        method: message.params.request.method,
        status: null,
        resource: message.params.type ?? "",
      });
    }
    if (message.method === "Network.responseReceived") {
      const url = message.params.response.url;
      const entry = [...this.requests].reverse().find((item) => item.url === url && item.status === null);
      if (entry !== undefined) entry.status = message.params.response.status;
    }
  }

  /**
   * @param {string} method
   * @param {Record<string, unknown>} [params]
   * @returns {Promise<any>}
   */
  send(method, params = {}) {
    if (!this.ready) {
      this.queue.push({ method, params });
      return Promise.resolve(null);
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Evaluate a function in the page and return its value.
   * @param {string} expression
   * @returns {Promise<any>}
   */
  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (result?.exceptionDetails) {
      throw new Error(
        `page exception: ${result.exceptionDetails.exception?.description ?? result.exceptionDetails.text}`,
      );
    }
    return result?.result?.value;
  }

  /**
   * Wait until an expression is true.
   * @param {string} expression
   * @param {{ timeout?: number, label?: string }} [options]
   * @returns {Promise<void>}
   */
  async waitFor(expression, options = {}) {
    const timeout = options.timeout ?? 8000;
    const started = Date.now();
    while (Date.now() - started < timeout) {
      if (await this.evaluate(`Boolean(${expression})`)) return;
      await sleep(50);
    }
    throw new Error(`timed out waiting for ${options.label ?? expression}`);
  }

  /**
   * @param {string} url
   * @returns {Promise<void>}
   */
  async goto(url) {
    // A hash-only change is a same-document navigation: the old page stays on screen and
    // the new one renders after an API round trip, so a caller that clicks straight away
    // clicks the page that is about to be replaced. A one-shot query parameter forces a
    // real document load, which is the state the journeys mean by "open this page".
    const [beforeHash, hash] = url.split("#");
    const separator = (beforeHash ?? "").includes("?") ? "&" : "?";
    this.navCount += 1;
    const fresh = `${beforeHash}${separator}_run=${this.navCount}${hash === undefined ? "" : `#${hash}`}`;
    await this.send("Page.navigate", { url: fresh });
    await this.waitFor('document.readyState === "complete"', { label: `load ${url}` });
    // The interface renders after its first API call; wait for the page to have content.
    await this.waitFor('document.querySelector("#main") && document.querySelector("#main").children.length > 0', {
      label: `first render of ${url}`,
    });
  }

  /** @param {string} selector */
  async click(selector) {
    const clicked = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.click();
      return true;
    })()`);
    if (clicked !== true) throw new Error(`nothing to click for ${selector}`);
  }

  /**
   * @param {string} selector
   * @param {string} value
   */
  async setValue(selector, value) {
    const done = await this.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      el.value = ${JSON.stringify(value)};
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    })()`);
    if (done !== true) throw new Error(`nothing to fill for ${selector}`);
  }

  /**
   * A real key press. The virtual key code matters: a page that listens for a key reads
   * `event.key`, and one that is driven by the browser's own focus handling (Tab, the arrows)
   * needs the code as well, so both are sent.
   * @param {string} key
   */
  async press(key) {
    /** @type {Record<string, number>} */
    const codes = {
      Escape: 27, Tab: 9, Enter: 13, " ": 32,
      ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39,
      Home: 36, End: 35,
    };
    const code = codes[key] ?? 0;
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", key, windowsVirtualKeyCode: code });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", key, windowsVirtualKeyCode: code });
  }

  /**
   * @param {number} width
   * @param {number} [height]
   */
  async resize(width, height = 900) {
    await this.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: width < 500,
    });
  }

  /** @param {boolean} reduce */
  async reducedMotion(reduce) {
    await this.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: reduce ? "reduce" : "no-preference" }],
    });
  }

  /**
   * @param {string} path
   * @returns {Promise<void>}
   */
  async screenshot(path) {
    const result = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, Buffer.from(result.data, "base64"));
  }

  /** Everything the page has drawn that came from the API, by its data-figure path. */
  figures() {
    return this.evaluate(`(() => {
      const out = {};
      for (const el of document.querySelectorAll("[data-figure]")) {
        out[el.getAttribute("data-figure")] = el.textContent;
      }
      return out;
    })()`);
  }

  /**
   * @param {string} path
   * @returns {Promise<any>}
   */
  fetchJson(path) {
    return this.evaluate(`fetch(${JSON.stringify(path)}, { credentials: "same-origin" }).then((r) => r.json())`);
  }

  /** Console errors and any request that did not stay on this origin. */
  audit() {
    const offOrigin = this.requests.filter((entry) => !entry.url.startsWith(this.origin) && !entry.url.startsWith("data:"));
    const failed = this.requests.filter(
      (entry) => entry.status !== null && entry.status >= 400 && !entry.url.includes("/favicon"),
    );
    return { console: [...this.console], offOrigin, failed };
  }

  resetAudit() {
    this.console.length = 0;
    this.requests.length = 0;
  }
}

/** @param {number} ms */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Start a headless Chrome with the given debugging port and wait for its page target.
 * @param {{ port: number, args?: string[] }} options
 * @returns {Promise<{ session: Session, close: () => Promise<void>, version: string }>}
 */
export async function launch(options) {
  const args = [
    "--headless=new",
    `--remote-debugging-port=${options.port}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--metrics-recording-only",
    "--mute-audio",
    "--window-size=1440,900",
    ...(options.args ?? []),
    "about:blank",
  ];

  const child = spawn("chromium", args, { stdio: ["ignore", "pipe", "pipe"] });
  /** @type {string} */
  let stderr = "";
  child.stderr?.on("data", (chunk) => {
    stderr += String(chunk);
  });

  const started = Date.now();
  /** @type {any} */
  let target = null;
  while (Date.now() - started < 30_000) {
    try {
      const list = await fetch(`http://127.0.0.1:${options.port}/json/list`).then((r) => r.json());
      target = list.find((entry) => entry.type === "page");
      if (target !== null) break;
    } catch {
      // not listening yet
    }
    await sleep(150);
  }
  if (target === null) {
    child.kill("SIGKILL");
    throw new Error(`chrome did not start: ${stderr.split("\n").slice(-5).join(" ")}`);
  }

  const version = await fetch(`http://127.0.0.1:${options.port}/json/version`)
    .then((r) => r.json())
    .then((data) => String(data.Browser ?? "unknown"));

  const session = new Session(String(target.webSocketDebuggerUrl), { origin: "http://" });
  await session.open();

  return {
    version,
    session,
    close: async () => {
      try {
        await session.send("Browser.close");
      } catch {
        // already gone
      }
      child.kill("SIGKILL");
    },
  };
}
