import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { currentMode, currentVariant, setMode, setVariant, THEMES } from "../../public/app/theme.js";

/*
 * T2-R1: the default look is Riso dark.
 *
 * The rule is one function deep (currentMode), so it is tested without a browser: a device with
 * no stored choice gets the theme's own mode, and the theme's own mode is dark for all three.
 * A stored choice - the member's own, or the account's, which is written into the same slots -
 * still wins, because the owner asked for a dark default, not for ignoring what people picked.
 */

type Store = Record<string, string>;

/** The device's own storage, replaced for one test so nothing leaks between them. */
function useStorage(store: Store = {}): Store {
  const stub = {
    getItem: (key: string): string | null => (key in store ? (store[key] ?? null) : null),
    setItem: (key: string, value: string): void => {
      store[key] = value;
    },
    removeItem: (key: string): void => {
      delete store[key];
    },
  };
  (globalThis as unknown as { localStorage: typeof stub }).localStorage = stub;
  return store;
}

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());

/** The smallest document the module paints onto, and a fetch that refuses (no network here). */
function useDocument(): { dataset: Record<string, string> } {
  const root = { dataset: {} as Record<string, string> };
  const global = globalThis as unknown as { document: unknown; fetch: unknown };
  global.document = {
    documentElement: root,
    head: { appendChild: () => undefined },
    createElement: () => ({ dataset: {} as Record<string, string>, textContent: "", remove: () => undefined }),
  };
  global.fetch = () => Promise.reject(new Error("no network in this test"));
  return root;
}

test("a device with no stored choice opens Riso in dark mode", () => {
  useStorage();
  assert.equal(currentVariant(), "riso", "the default theme is not Riso");
  assert.equal(currentMode(), "dark", "the default mode is not dark");
});

test("no theme opens light: all three carry their own dark default", () => {
  for (const [key, theme] of Object.entries(THEMES)) {
    assert.equal(theme.mode, "dark", `${key} opens light, and the owner asked for a dark default`);
  }
});

test("a stored choice still wins, light included", () => {
  useStorage({ "ossledger.variant": "riso", "ossledger.mode": "light" });
  assert.equal(currentMode(), "light", "a member who chose light was overruled by the new default");

  useStorage({ "ossledger.variant": "ember" });
  assert.equal(currentVariant(), "ember");
  assert.equal(currentMode(), "dark", "Ember with no stored mode does not keep its own dark default");

  useStorage({ "ossledger.mode": "light" });
  assert.equal(currentVariant(), "riso", "a stored mode changed the theme");
  assert.equal(currentMode(), "light");
});

test("choosing a theme with no stored mode keeps each theme's own default", () => {
  const store = useStorage();
  const root = useDocument();
  setVariant("tide");
  assert.equal(store["ossledger.variant"], "tide");
  assert.equal(root.dataset["theme"], "dark", "Tide lost its own dark default");
  assert.equal(currentMode(), "dark", "Tide lost its own dark default");

  setVariant("riso");
  assert.equal(root.dataset["theme"], "dark", "Riso did not open dark after a theme change");

  // An explicit mode choice is the member's, and survives a theme change.
  setMode("light");
  setVariant("ember");
  assert.equal(root.dataset["theme"], "light", "a chosen mode did not survive a theme change");
  assert.equal(currentMode(), "light", "a chosen mode did not survive a theme change");
});

test("an unknown stored variant falls back to Riso dark, not to a blank look", () => {
  useStorage({ "ossledger.variant": "nebula" });
  assert.equal(currentVariant(), "riso");
  assert.equal(currentMode(), "dark");
});

test("the mode is decided in one place, and the signed-out page gets the same default", () => {
  // The signed-out page is painted by boot()'s paint() before any account read, so it follows
  // whatever this module says. If any other client file set the theme attribute, the two could
  // disagree and the signed-out page would keep the old default.
  const files = ["main.js", "chrome.js", "pages/settings.js", "tour.js"];
  for (const name of files) {
    const source = readFileSync(join(ROOT, "public", "app", name), "utf8");
    assert.doesNotMatch(source, /documentElement\.dataset\.theme\s*=/, `${name} sets the mode itself`);
  }
  const main = readFileSync(join(ROOT, "public", "app", "main.js"), "utf8");
  const paintAt = main.indexOf("paint();");
  const accountAt = main.indexOf("await api.me();");
  assert.ok(paintAt > 0, "the interface never paints the theme");
  assert.ok(paintAt < accountAt, "the theme is painted after the account read, so the signed-out page can flash");
});
