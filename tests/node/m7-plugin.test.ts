import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import worker from "../../src/index.ts";
import { sqliteDb, seedMember } from "./sqlite-d1.ts";
import { m3Env, sessionCookie } from "./m3-helpers.ts";
import { createToken } from "../../src/tokens.ts";

/**
 * M7: the Hermes Desktop plugin.
 *
 * Two things are being proved here, and they are different:
 *
 *  1. **The built artifact is loadable by the host's own loader rules** (G4). The test does what
 *     the loader does: it reads `desktop/desktop/plugin.js`, rewrites the SDK specifiers to live shims,
 *     imports it as a blob, and hands the default export a plugin context. If the artifact had a
 *     relative import, a specifier the loader cannot map, or no default export, this would not
 *     get as far as calling `register`.
 *  2. **What it does with a token** (G5, A20). With settings present the panel fetches; the test
 *     records those requests and insists they are GETs to the member's own platform, with the
 *     token in the Authorization header and never in a URL. And on the platform side, a read
 *     token is refused on a write route - the token the plugin holds cannot change anything.
 *
 * What this cannot prove, and the report says so: that the real desktop app renders the panel.
 * That needs a running Hermes Desktop, which this build must not touch.
 */

declare global {
  // eslint-disable-next-line no-var
  var __HERMES_HOOKS__: { slots: unknown[]; index: number } | undefined;
  // The list the React shim drops effects into (see REACT_SHIM's useEffect). Declared so the
  // test can read it without reaching for `any`.
  // eslint-disable-next-line no-var
  var __HERMES_TEST_EFFECTS__: (() => unknown)[] | undefined;
}

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

/** The effects the shim collected, resetting the list first. */
function effects() {
  globalThis.__HERMES_TEST_EFFECTS__ = globalThis.__HERMES_TEST_EFFECTS__ ?? [];
  return globalThis.__HERMES_TEST_EFFECTS__;
}
const ARTIFACT = join(ROOT, "desktop", "desktop", "plugin.js");

/**
 * The React shim: the smallest surface the panel uses. `useEffect` runs its function straight
 * away so the panel's first read happens inside the test rather than after a render tick.
 */
const REACT_SHIM = `
export const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children });
globalThis.__HERMES_HOOKS__ = globalThis.__HERMES_HOOKS__ ?? { slots: [], index: 0 };
export const useState = (initial) => {
  const hooks = globalThis.__HERMES_HOOKS__;
  const slot = hooks.index++;
  if (!(slot in hooks.slots)) hooks.slots[slot] = typeof initial === "function" ? initial() : initial;
  const set = (next) => { hooks.slots[slot] = typeof next === "function" ? next(hooks.slots[slot]) : next; };
  return [hooks.slots[slot], set];
};
export const useCallback = (fn) => fn;
export const useEffect = (fn) => { globalThis.__HERMES_TEST_EFFECTS__.push(fn); };
export const useMemo = (fn) => fn();
export const useRef = (value) => ({ current: value });
export default { createElement, useState, useCallback, useEffect };
`;

/**
 * Import the artifact the way the loader does: SDK specifiers rewritten to shims, then a blob
 * import. Returns the default export (the plugin object).
 */
async function loadArtifact() {
  const source = readFileSync(ARTIFACT, "utf8");
  const reactShim = `data:text/javascript;base64,${Buffer.from(REACT_SHIM).toString("base64")}`;
  const sdkShim = `data:text/javascript;base64,${Buffer.from("export default {};").toString("base64")}`;
  const rewritten = source
    .replace(/(from\s*)(['"])react\2/g, `$1"${reactShim}"`)
    .replace(/(from\s*)(['"])@hermes\/plugin-sdk\2/g, `$1"${sdkShim}"`);
  const blob = `data:text/javascript;base64,${Buffer.from(rewritten).toString("base64")}`;
  const module = await import(blob);
  return module.default;
}

/**
 * Render one element the way React would: if the element's type is a component function, call
 * it with its props. The shim has no reconciler, so this is the step that actually runs the
 * panel's body (and therefore its hooks) inside the test.
 */
function renderOnce(element: any): any {
  /** @type {any} */
  let current = element;
  for (let depth = 0; depth < 5 && current !== null && typeof current === "object" && typeof current.type === "function"; depth += 1) {
    current = current.type(current.props ?? {});
  }
  return current;
}


/** Reset the shim's hook state, so one test's panel never sees another's. */
function resetHooks() {
  globalThis.__HERMES_HOOKS__ = { slots: [], index: 0 };
}

/**
 * Mount the panel the way a host would: render, run the effects it asked for, let its reads
 * settle, then render again so the state they set is what comes back.
 */
async function mountPanel(panel: any): Promise<any> {
  resetHooks();
  effects().length = 0;
  renderOnce(panel.render());
  for (const effect of [...effects()]) effect();
  await new Promise((resolve) => setTimeout(resolve, 20));
  globalThis.__HERMES_HOOKS__!.index = 0;
  return renderOnce(panel.render());
}

/**
 * A plugin context with just what the panel uses, recording what it registers.
 *
 * The renderer holds no settings and no token: it asks its own backend with `ctx.rest`. `rest`
 * is whatever the test's fake backend answers, and every route it is asked for is recorded.
 * `storage` is a trap on purpose: the plugin must not go looking for settings there (the host
 * does not write them there, which was AUD-26), and a read would be a failure.
 */
function fakeContext(backend: (path: string) => any, reads: string[] = []): { registered: any[]; ctx: any; reads: string[]; storageReads: string[] } {
  const registered: any[] = [];
  const storageReads: string[] = [];
  return {
    registered,
    reads,
    storageReads,
    ctx: {
      source: "plugin:ossledger",
      register: (contribution: any) => {
        registered.push(contribution);
        return () => undefined;
      },
      registerMany: (list: any[]) => {
        registered.push(...list);
        return () => undefined;
      },
      onDispose: () => undefined,
      onEvent: () => () => undefined,
      rest: async (path: string, options?: any) => {
        reads.push(`${String(options?.method ?? "GET")} ${path}`);
        return backend(path);
      },
      socket: () => () => undefined,
      os: { notify: () => undefined, openExternal: async () => false, revealPath: async () => false, writeClipboard: async () => false },
      storage: {
        get: (key: string, fallback: any) => {
          storageReads.push(key);
          return fallback;
        },
        set: () => undefined,
        remove: () => undefined,
      },
      i18n: { t: (key: string) => key },
    },
  };
}

/** What the backend answers (see desktop/dashboard/plugin_api.py's envelope). */
function fakeBackend(options: { configured: boolean; hasPod?: boolean; failing?: Record<string, "envelope" | "throws-a-code" | "throws-nothing-useful"> }) {
  return (path: string) => {
    const failure = options.failing?.[path];
    if (failure === "envelope") return { ok: false, message: "That pod was not found. Check the pod id in this plugin's settings." };
    if (failure === "throws-a-code") throw new Error("not_found");
    if (failure === "throws-nothing-useful") throw undefined;
    if (path === "/status") return { configured: options.configured, has_pod: options.hasPod === true };
    if (path === "/needs") return { ok: true, data: { rows: [{ id: "pr-1", title: "A pull request", repo: "acme/rocket", number: 1, next_step: "Rebase" }] } };
    if (path === "/alerts") return { ok: true, data: { unread: [{ id: "al-1", text: "A review arrived", kind_label: "Review", when_display: "2 days ago" }], unread_total: 1 } };
    if (path === "/leaderboard") return { ok: true, data: { week: "2026-W50", rows: [{ rank: 1, login: "fixture-dev", you: true, score_display: "9" }] } };
    throw new Error(`the panel asked its backend for an unknown route: ${path}`);
  };
}

test("G4: the built artifact loads through the loader's own rules and registers its panel", async () => {
  const source = readFileSync(ARTIFACT, "utf8");

  // The contract the loader enforces, checked on the artifact rather than the source.
  assert.match(source, /export\s*\{[^}]*as\s+default[^}]*\}|export\s+default\b/, "the artifact has no default export");
  assert.equal(/from\s*['"]\.[^'"]*['"]/.test(source), false, "the artifact has a relative import");
  assert.equal(/require\s*\(/.test(source), false, "the artifact uses require()");

  effects().length = 0;
  const plugin = /** @type {any} */ (await loadArtifact());
  assert.equal(plugin.id, "ossledger");
  assert.equal(plugin.defaultEnabled, false, "the plugin would start reading before the member turned it on");
  assert.equal(typeof plugin.register, "function");

  const { ctx, registered } = fakeContext(fakeBackend({ configured: false }));
  plugin.register(ctx);
  assert.equal(registered.length, 1, "the plugin registered nothing");
  const panel = /** @type {any} */ (registered[0]);
  assert.equal(panel.id, "panel");
  assert.equal(panel.area, "secondarySidebar");
  assert.equal(panel.title, "OSSLedger");
  assert.equal(typeof panel.render, "function");

  // With nothing configured the panel must say what to set - and must not fetch anything.
  const calls: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    calls.push(String(input));
    throw new Error("the renderer must not call the network itself");
  }) as typeof fetch;
  try {
    const tree = await mountPanel(panel);
    assert.ok(tree !== null && typeof tree === "object", "the panel rendered nothing");
    // The empty state is the instruction, not an empty box.
    assert.match(JSON.stringify(tree), /personal API token/, "the empty state does not say what to set");
    assert.equal(calls.length, 0, "the panel made a network request of its own");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("G5: the panel's three reads go to its own backend as plain GETs, and the renderer never touches the network or the settings store", async () => {
  const plugin = /** @type {any} */ (await loadArtifact());
  const { ctx, registered, reads, storageReads } = fakeContext(fakeBackend({ configured: true, hasPod: true }));
  plugin.register(ctx);
  const panel = /** @type {any} */ (registered[0]);

  const fetched: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any) => {
    fetched.push(String(input));
    throw new Error("the renderer must not call the network itself");
  }) as typeof fetch;
  try {
    const tree = await mountPanel(panel);
    const text = JSON.stringify(tree);
    assert.match(text, /A pull request/, "the pull-request surface was not shown");
    assert.match(text, /A review arrived/, "the alerts surface was not shown");
    assert.match(text, /fixture-dev/, "the leaderboard surface was not shown");

    assert.deepEqual(
      [...new Set(reads)].sort(),
      ["GET /alerts", "GET /leaderboard", "GET /needs", "GET /status"],
      "the panel asked its backend for something other than the three read routes and the status",
    );
    for (const read of reads) assert.match(read, /^GET /, `the plugin made a non-GET request: ${read}`);
    assert.deepEqual(fetched, [], "the renderer called the network itself");
    assert.deepEqual(storageReads, [], "the renderer went looking for settings in plugin storage");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("AUD-27: a section that fails shows its own sentence and never blanks the others", async () => {
  const plugin = /** @type {any} */ (await loadArtifact());
  for (const mode of ["envelope", "throws-a-code", "throws-nothing-useful"] as const) {
    const { ctx, registered } = fakeContext(fakeBackend({ configured: true, hasPod: true, failing: { "/leaderboard": mode } }));
    plugin.register(ctx);
    const panel = /** @type {any} */ (registered[0]);
    const text = JSON.stringify(await mountPanel(panel));
    assert.match(text, /A pull request/, `${mode}: a bad optional pod id blanked the pull requests`);
    assert.match(text, /A review arrived/, `${mode}: a bad optional pod id blanked the alerts`);
    assert.match(text, /Leaderboard/, `${mode}: the failed section vanished instead of explaining itself`);
    assert.doesNotMatch(text, /not_found|HTTP \d{3}|undefined/, `${mode}: a raw code reached the screen`);
    assert.match(text, /could not be loaded|was not found/, `${mode}: the failed section does not say what happened in words`);
    assert.match(text, /Try again/, `${mode}: no way to try again`);
  }
});

test("hermaguard: a host with no ctx.onEvent still gets a working panel", async () => {
  const plugin = /** @type {any} */ (await loadArtifact());
  const { ctx, registered } = fakeContext(fakeBackend({ configured: true, hasPod: false }));
  delete (ctx as any).onEvent;
  plugin.register(ctx);
  const text = JSON.stringify(await mountPanel(registered[0]));
  assert.match(text, /A pull request/, "the panel failed to mount without ctx.onEvent");
});

function findButton(node: any, label: string): any {
  if (node === null || typeof node !== "object") return null;
  if (node.type === "button" && (node.children ?? []).some((child: any) => child === label)) return node;
  for (const child of [...(node.children ?? []), ...(Array.isArray(node.props?.children) ? node.props.children : [])]) {
    const found = Array.isArray(child) ? child.map((item) => findButton(item, label)).find(Boolean) : findButton(child, label);
    if (found) return found;
  }
  return null;
}

test("hermaguard: Try again after a failed status read brings the panel back", async () => {
  const plugin = /** @type {any} */ (await loadArtifact());
  let down = true;
  const backend = fakeBackend({ configured: true, hasPod: false });
  const { ctx, registered } = fakeContext((path) => {
    if (path === "/status" && down) throw new Error("not_found");
    return backend(path);
  });
  plugin.register(ctx);
  const first = await mountPanel(registered[0]);
  assert.match(JSON.stringify(first), /did not answer/, "the failed status read was not shown");
  const retry = findButton(first, "Try again");
  assert.ok(retry !== null, "no Try again button on the failed panel");

  down = false;
  retry.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 20));
  globalThis.__HERMES_HOOKS__!.index = 0;
  const second = JSON.stringify(renderOnce(registered[0].render()));
  assert.match(second, /A pull request/, "Try again did not bring the panel back");
  assert.doesNotMatch(second, /did not answer/, "the failure card stayed after a good read");
});

test("AUD-27: a required section failing does not blank the other required section", async () => {
  const plugin = /** @type {any} */ (await loadArtifact());
  const { ctx, registered } = fakeContext(fakeBackend({ configured: true, hasPod: false, failing: { "/needs": "throws-a-code" } }));
  plugin.register(ctx);
  const panel = /** @type {any} */ (registered[0]);
  const text = JSON.stringify(await mountPanel(panel));
  assert.match(text, /A review arrived/, "the alerts went blank because the pull requests failed");
  assert.doesNotMatch(text, /not_found/, "a raw code reached the screen");
});

test("G5: the manifest and plugin.yaml agree, and the plugin is read-only on paper too", () => {
  const manifest = JSON.parse(readFileSync(join(ROOT, "desktop", "dashboard", "manifest.json"), "utf8"));
  const yaml = readFileSync(join(ROOT, "desktop", "plugin.yaml"), "utf8");
  assert.equal(manifest.name, /^name:\s*(\S+)\s*$/m.exec(yaml)?.[1], "the manifest name and plugin.yaml name disagree");
  assert.equal(manifest.read_only, true, "the manifest does not declare the plugin read-only");
  assert.ok(Array.isArray(manifest.settings) && manifest.settings.includes("api_token"), "the manifest does not name the token setting");

  const readme = readFileSync(join(ROOT, "desktop", "README.md"), "utf8");
  assert.match(readme, /unencrypted/i, "the README does not say the token is unencrypted");
  assert.match(readme, /revoke/i, "the README does not say the token can be revoked");

  const licence = readFileSync(join(ROOT, "desktop", "LICENSE"), "utf8");
  assert.match(licence, /MIT License/, "the plugin folder has no MIT licence of its own (D17)");
});

/* --------------------------------------------------------------------------- */
/* A20: the token the plugin holds cannot write                                */
/* --------------------------------------------------------------------------- */

test("A20: the read token a plugin holds is refused on every write route", async () => {
  const handle = sqliteDb();
  const member = { id: "u-plugin", githubId: "9009", login: "plugin-user" };
  seedMember(handle, member);
  const env = m3Env(handle);
  handle.raw.prepare("INSERT INTO repos (id, owner, name) VALUES ('5001', 'acme', 'rocket')").run();

  const created = await createToken(handle.db, member, { name: "Desktop panel", permission: "read" }, "2026-12-12T00:00:00.000Z");

  const attempt = async (method: string, path: string, body?: unknown) => {
    const response = await worker.fetch(
      new Request(`https://ossledger.test${path}`, {
        method,
        headers: { authorization: `Bearer ${created.token}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
      env,
    );
    return response.status;
  };

  // The one route a read token may use, to prove the token itself is valid.
  assert.equal(await attempt("GET", "/api/v1/prs?group=needs"), 200, "the read token is not even valid for reads");

  // Every write route the plugin could reach, refused.
  assert.equal(await attempt("POST", "/api/v1/contributions", { repo: "acme/rocket", number: 3, title: "x", url: "https://github.com/acme/rocket/pull/3" }), 403);
  assert.equal(await attempt("POST", "/api/v1/sync"), 403);
  assert.equal(await attempt("POST", "/api/v1/prs/snooze", { id: "pr-1" }), 403);
  assert.equal(await attempt("POST", "/api/v1/alerts/al-1/seen"), 403, "a read token marked an alert seen");
  assert.equal(await attempt("POST", "/api/v1/lessons", { text: "x", target: "bundle" }), 403, "a read token recorded a lesson");

  // And nothing was written.
  const rows = handle.raw.prepare("SELECT COUNT(*) AS n FROM pull_requests").get() as { n: number };
  assert.equal(Number(rows.n), 0, "a refused write still landed");
  handle.close();
});

/* --------------------------------------------------------------------------- */
/* AUD-19: the token stays in the backend; revoking it stops the plugin at once   */
/* --------------------------------------------------------------------------- */

test("AUD-19: the renderer holds no credential: no fetch, no header, no storage read, no token in anything it shows", async () => {
  const artifact = readFileSync(ARTIFACT, "utf8");
  for (const [what, pattern] of [
    ["a fetch call", /\bfetch\s*\(/],
    ["an authorization header", /authorization/i],
    ["a bearer token", /bearer/i],
    ["a plugin storage read", /\.storage\b/],
    ["a token variable", /\.token\b|\btoken\s*[:=]/],
  ] as const) {
    assert.equal(pattern.test(artifact), false, `the built renderer contains ${what}`);
  }

  // Even a backend that (wrongly) sent a token in its answer would not make the panel print it:
  // the panel only renders the fields it knows.
  const plugin = /** @type {any} */ (await loadArtifact());
  const leaky = (path: string) => {
    const answer: any = fakeBackend({ configured: true, hasPod: true })(path);
    return { ...answer, token: "secret-token-value" };
  };
  const { ctx, registered } = fakeContext(leaky);
  plugin.register(ctx);
  const text = JSON.stringify(await mountPanel(registered[0]));
  assert.equal(text.includes("secret-token-value"), false, "the panel printed a token");
});

test("AUD-19: revoking the token in OSSLedger stops all three of the plugin's reads at the next request", async () => {
  const handle = sqliteDb();
  const member = { id: "u-revoke", githubId: "9010", login: "revoke-user" };
  seedMember(handle, member);
  const env = m3Env(handle);
  const podMade = await worker.fetch(
    new Request("https://ossledger.test/api/v1/spaces", {
      method: "POST",
      headers: { cookie: await sessionCookie(handle, member.id), origin: "https://ossledger.test", "content-type": "application/json" },
      body: JSON.stringify({ name: "Revoke pod" }),
    }),
    env,
  );
  assert.equal(podMade.status, 201);
  const podId = ((await podMade.json()) as { id: string }).id;
  const created = await createToken(handle.db, member, { name: "Desktop panel", permission: "read" }, "2026-12-12T00:00:00.000Z");

  const read = async (path: string) => {
    const response = await worker.fetch(
      new Request(`https://ossledger.test${path}`, { headers: { authorization: `Bearer ${created.token}` } }),
      env,
    );
    return { status: response.status, body: (await response.json().catch(() => null)) as any };
  };
  const paths = ["/api/v1/prs?group=needs&limit=5", "/api/v1/alerts", `/api/v1/spaces/${podId}/leaderboard`];
  for (const path of paths) assert.equal((await read(path)).status, 200, `${path} did not work before revoking`);

  const revoke = await worker.fetch(
    new Request(`https://ossledger.test/api/v1/settings/tokens?id=${created.id}`, {
      method: "DELETE",
      headers: { cookie: await sessionCookie(handle, member.id), origin: "https://ossledger.test" },
    }),
    env,
  );
  assert.equal(revoke.status, 200);

  for (const path of paths) {
    const after = await read(path);
    assert.equal(after.status, 401, `${path} still worked after the token was revoked`);
    assert.deepEqual(after.body, { error: "revoked_token" });
  }
  handle.close();
});
