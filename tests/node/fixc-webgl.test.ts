import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

/**
 * AUD-22 (fix round, lane C): the WebGL background does not leak GPU objects.
 *
 * public/app/effects.js compiled two shaders, a program and a buffer on every theme or mode
 * change and never deleted any of them, so a long session that switched themes grew without
 * bound. The audit could not see it run (its browser had WebGL off); this test can, because the
 * WebGL context here is a counting stub: every create call adds a live object, every delete call
 * removes one, and the count after many switches must not grow.
 *
 * The page's own DOM is stubbed just far enough for effects.js to run in Node.
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
const EFFECTS = join(ROOT, "public", "app", "effects.js");

interface Counting {
  live: Set<string>;
  created: number;
  deleted: number;
  context: Record<string, unknown>;
}

function countingContext(): Counting {
  const live = new Set<string>();
  const counts = { created: 0, deleted: 0, next: 0 };
  const make = (kind: string) => () => {
    const handle = `${kind}#${(counts.next += 1)}`;
    live.add(handle);
    counts.created += 1;
    return { handle };
  };
  const remove = (kind: string) => (object: { handle?: string } | null) => {
    if (object === null || object === undefined || object.handle === undefined) return;
    if (live.delete(object.handle)) counts.deleted += 1;
    void kind;
  };
  const context: Record<string, unknown> = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    ARRAY_BUFFER: 5,
    STATIC_DRAW: 6,
    FLOAT: 7,
    TRIANGLES: 8,
    createShader: make("shader"),
    createProgram: make("program"),
    createBuffer: make("buffer"),
    deleteShader: remove("shader"),
    deleteProgram: remove("program"),
    deleteBuffer: remove("buffer"),
    shaderSource: () => undefined,
    compileShader: () => undefined,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    attachShader: () => undefined,
    detachShader: () => undefined,
    bindAttribLocation: () => undefined,
    linkProgram: () => undefined,
    bindBuffer: () => undefined,
    bufferData: () => undefined,
    enableVertexAttribArray: () => undefined,
    vertexAttribPointer: () => undefined,
    useProgram: () => undefined,
    getUniformLocation: () => ({}),
    uniform1f: () => undefined,
    uniform2f: () => undefined,
    uniform3f: () => undefined,
    drawArrays: () => undefined,
    viewport: () => undefined,
  };
  return {
    live,
    context,
    get created() {
      return counts.created;
    },
    get deleted() {
      return counts.deleted;
    },
  };
}

/** Install the few browser globals effects.js touches, and hand back what the test needs. */
function installDom(gl: Counting) {
  const listeners: Record<string, ((event: unknown) => void)[]> = {};
  const removed: string[] = [];
  const root = { dataset: { variant: "riso", theme: "dark" } as Record<string, string>, classList: { add: () => undefined, remove: () => undefined } };
  const canvas = {
    id: "",
    width: 0,
    height: 0,
    setAttribute: () => undefined,
    getContext: () => gl.context,
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      (listeners[`canvas:${type}`] ??= []).push(fn);
    },
    remove: () => removed.push("canvas"),
  };
  const doc = {
    documentElement: root,
    body: { prepend: () => undefined },
    hidden: false,
    createElement: () => canvas,
    getElementById: () => null,
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      (listeners[`document:${type}`] ??= []).push(fn);
    },
    removeEventListener: () => undefined,
  };
  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    devicePixelRatio: 1,
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      (listeners[`window:${type}`] ??= []).push(fn);
    },
    removeEventListener: (type: string) => {
      removed.push(`window:${type}`);
    },
    location: { reload: () => undefined },
  };
  const g = globalThis as unknown as Record<string, unknown>;
  g.document = doc;
  g.window = win;
  g.HTMLElement = class {};
  g.matchMedia = () => ({ matches: false });
  g.requestAnimationFrame = () => 0;
  g.cancelAnimationFrame = () => undefined;
  g.performance = { now: () => 1000 };
  g.fetch = async () => new Response("void main(){}", { status: 200 });
  return { root, listeners, removed };
}

async function freshEffects() {
  return (await import(`${EFFECTS}?run=${Math.random()}`)) as {
    startBackground: () => Promise<void>;
    paintBackground: () => Promise<void>;
    stopBackground?: () => void;
  };
}

test("AUD-22: switching theme and mode many times does not grow the count of live GPU objects", async () => {
  const gl = countingContext();
  const dom = installDom(gl);
  const effects = await freshEffects();
  await effects.startBackground();
  const afterStart = gl.live.size;
  assert.ok(afterStart > 0, "the stub saw no GPU objects at all: the test is not exercising the background");

  const variants = ["riso", "ember", "tide"];
  for (let i = 0; i < 60; i += 1) {
    dom.root.dataset.variant = variants[i % 3] ?? "riso";
    dom.root.dataset.theme = i % 2 === 0 ? "light" : "dark";
    await effects.paintBackground();
  }

  assert.ok(gl.created > 60, `only ${gl.created} objects were created across 60 switches; the test did not rebuild the program`);
  assert.ok(
    gl.live.size <= afterStart,
    `live GPU objects grew from ${afterStart} to ${gl.live.size} across 60 theme switches (${gl.created} created, ${gl.deleted} deleted)`,
  );
  // One program and one buffer are all that should be alive once the shaders are linked.
  assert.ok(gl.live.size <= 2, `${gl.live.size} GPU objects are still alive: ${[...gl.live].join(", ")}`);
});

test("AUD-22: tearing the background down deletes everything it created", async () => {
  const gl = countingContext();
  installDom(gl);
  const effects = await freshEffects();
  await effects.startBackground();
  await effects.paintBackground();
  assert.equal(typeof effects.stopBackground, "function", "there is no teardown for the background");
  effects.stopBackground?.();
  assert.equal(gl.live.size, 0, `teardown left ${[...gl.live].join(", ")} alive`);
});

test("AUD-22: a shader that fails to compile does not leak the ones that did", async () => {
  const gl = countingContext();
  installDom(gl);
  let compiles = 0;
  gl.context.getShaderParameter = () => {
    compiles += 1;
    return compiles !== 2; // the vertex shader is fine, the fragment shader is not
  };
  const effects = await freshEffects();
  await effects.startBackground();
  assert.equal(gl.live.size, 0, `a failed compile left ${[...gl.live].join(", ")} alive`);
});
