import { test } from "node:test";
import assert from "node:assert/strict";
import { FakeGitHub } from "./fake-github.ts";
import {
  createGithubClient,
  GithubCrossOriginError,
  GithubOpaqueRedirectError,
  newBudget,
} from "../../src/github.ts";

/**
 * The token goes to GitHub and nowhere else.
 *
 * Before M3 puts members' real tokens through this client, two properties have to
 * hold, and neither is visible from the happy path:
 *   1. a request to any origin other than the configured API base is refused before
 *      it is made, so the Authorization header is never sent off-origin;
 *   2. redirects are not followed by the platform - the client follows them itself,
 *      only to the same origin, and each hop costs a call. A redirect it cannot read
 *      is refused rather than guessed at.
 */

const BASE = "http://fake.local";

function clientFor(gh: FakeGitHub, limit = 10) {
  const budget = newBudget(limit);
  return {
    budget,
    client: createGithubClient({
      base: BASE,
      token: "x",
      budget,
      fetchImpl: gh.fetch as unknown as typeof fetch,
      sleep: async () => {},
    }),
  };
}

test("an absolute URL off the API origin is refused without a request", async () => {
  const gh = new FakeGitHub();
  const { client } = clientFor(gh);

  await assert.rejects(
    async () => client.get("https://evil.example/steal"),
    (error: unknown) => error instanceof GithubCrossOriginError,
    "a cross-origin URL was fetched",
  );
  assert.equal(gh.calls.length, 0, "the client made a request to a foreign origin");
});

test("a redirect off the API origin is refused before the hop is made", async () => {
  const gh = new FakeGitHub();
  gh.redirectTo.set("/redirects-out", "https://evil.example/collect");
  const { client } = clientFor(gh);

  await assert.rejects(
    async () => client.get("/redirects-out"),
    (error: unknown) => error instanceof GithubCrossOriginError,
    "a cross-origin redirect was followed",
  );
  assert.equal(gh.calls.length, 1, "the client followed the redirect to the foreign origin");
  assert.ok(
    gh.calls.every((url) => new URL(url).origin === BASE),
    `a request left the API origin: ${gh.calls.join(", ")}`,
  );
});

test("a same-origin redirect is followed by the client and counted as a call", async () => {
  const gh = new FakeGitHub();
  gh.redirectTo.set("/old-path", `${BASE}/repositories/5001`);
  gh.repos.set("acme/rocket", { id: 5001, full_name: "acme/rocket", language: "Rust" });
  const { client, budget } = clientFor(gh);

  const response = await client.get("/old-path");
  assert.equal(response.status, 200);
  assert.equal(response.finalUrl, `${BASE}/repositories/5001`, "the reported final URL is not the followed hop");
  assert.equal(budget.used, 2, `the redirect hop was not counted (used ${budget.used})`);
  assert.equal(gh.lastRedirectMode, "manual", "the platform was allowed to follow redirects itself");
});

test("the platform is never asked to follow redirects on our behalf", async () => {
  const gh = new FakeGitHub();
  gh.repos.set("acme/rocket", { id: 5001, full_name: "acme/rocket", language: "Rust" });
  const { client } = clientFor(gh);

  await client.get("/repos/acme/rocket");
  assert.equal(gh.lastRedirectMode, "manual");
  assert.equal(gh.lastAuthorization, "Bearer x", "the Authorization header was not sent to the API origin");
});

test("a redirect the runtime will not let us read is refused, not guessed", async () => {
  const gh = new FakeGitHub();
  // 302 with no Location: what Workers returns for redirect: "manual".
  gh.redirectTo.set("/opaque", null);
  const { client } = clientFor(gh);

  await assert.rejects(
    async () => client.get("/opaque"),
    (error: unknown) => error instanceof GithubOpaqueRedirectError,
    "an unreadable redirect was followed anyway",
  );
});
