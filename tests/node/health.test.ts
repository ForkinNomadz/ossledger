import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../../src/index.ts";
import { fakeD1, fakeEnv } from "./stub-db.ts";

const HEALTH_KEYS = ["database", "last_successful_sync_at", "service", "status", "version"];

async function getHealth(env = fakeEnv()) {
  const res = await worker.fetch(new Request("https://ossledger.test/health"), env);
  return { res, body: (await res.json()) as Record<string, unknown> };
}

test("GET /health answers 200 JSON with no-store and nosniff", async () => {
  const { res, body } = await getHealth();
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /application\/json/);
  assert.equal(res.headers.get("cache-control"), "no-store");
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");
  assert.equal(body["status"], "ok");
  assert.equal(body["service"], "ossledger");
});

test("A23 seed: /health leaks no per-member field and sets no cookie", async () => {
  const { res, body } = await getHealth();

  assert.equal(res.headers.get("set-cookie"), null);
  assert.deepEqual(Object.keys(body).sort(), HEALTH_KEYS);

  const memberField = /login|user|member|account|email|token|cookie|session|\bid\b/i;
  for (const key of Object.keys(body)) {
    assert.doesNotMatch(key, memberField, `per-member looking field on /health: ${key}`);
  }
});

test("/health reports the last successful sync time from D1", async () => {
  const d1 = fakeD1({ firstRow: { finished_at: "2026-12-10T02:00:03Z" } });
  const { body } = await getHealth(fakeEnv({}, d1));

  assert.equal(body["last_successful_sync_at"], "2026-12-10T02:00:03Z");
  assert.equal(body["database"], "ok");
  assert.equal(d1.queries.length, 1);
  assert.match(d1.queries[0]?.sql ?? "", /FROM sync_runs/);
});

test("/health reports null when no sync has succeeded yet", async () => {
  const { body } = await getHealth(fakeEnv({}, fakeD1({ firstRow: null })));
  assert.equal(body["last_successful_sync_at"], null);
  assert.equal(body["database"], "ok");
});

test("NFR5 seed: a dead database still answers 200 but says so", async () => {
  const { res, body } = await getHealth(fakeEnv({}, fakeD1({ throws: true })));
  assert.equal(res.status, 200);
  assert.equal(body["status"], "ok");
  assert.equal(body["database"], "unavailable");
  assert.equal(body["last_successful_sync_at"], null);
});
