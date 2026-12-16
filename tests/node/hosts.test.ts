import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { discordWebhookBase, githubApiBase, githubWebBase } from "../../src/hosts.ts";
import type { Env } from "../../src/env.ts";

/**
 * The host variables, and the rule that they are honoured in development only.
 *
 * Each of them carries something that must not reach a stranger: a member's GitHub token, the
 * upstream write credential, or the alert traffic. The first three tests prove the helpers; the
 * last one proves nobody reads the variables around them, which is how the mistake came back
 * the first time (review of M3/M4, finding c).
 */

const ROOT = fileURLToPath(new URL("../..", import.meta.url).toString());
/** Only the fields the host helpers look at: these tests are about two variables. */
function envWith(overrides: Partial<Env>): Env {
  return { ENVIRONMENT: "development", ...overrides } as Env;
}

test("a deployed instance talks to GitHub and Discord, whatever the variables say", () => {
  const env = envWith({
    ENVIRONMENT: "production",
    GITHUB_API_BASE: "https://attacker.example",
    GITHUB_OAUTH_BASE: "https://attacker.example",
    DISCORD_WEBHOOK_BASE: "https://attacker.example/webhooks",
  });

  assert.equal(githubApiBase(env), "https://api.github.com");
  assert.equal(githubWebBase(env), "https://github.com");
  assert.equal(discordWebhookBase(env), "https://discord.com/api/webhooks");
});

test("development is the one place a variable is obeyed, and a blank one is not an override", () => {
  const dev = envWith({
    GITHUB_API_BASE: "http://fake.local/",
    GITHUB_OAUTH_BASE: "http://fake.local/",
    DISCORD_WEBHOOK_BASE: "http://fake.local/webhooks/",
  });
  // Trailing slashes are trimmed, so a caller can join without doubling one.
  assert.equal(githubApiBase(dev), "http://fake.local");
  assert.equal(githubWebBase(dev), "http://fake.local");
  assert.equal(discordWebhookBase(dev), "http://fake.local/webhooks");

  const blank = envWith({
    GITHUB_API_BASE: "   ",
    GITHUB_OAUTH_BASE: "",
    DISCORD_WEBHOOK_BASE: "",
  });
  assert.equal(githubApiBase(blank), "https://api.github.com");
  assert.equal(githubWebBase(blank), "https://github.com");
  assert.equal(discordWebhookBase(blank), "https://discord.com/api/webhooks");
});

test("no file in src/ reads a host variable except the helper that owns it", () => {
  // The rule from the review: "one helper per variable, used everywhere". A direct read is how
  // the next one gets in, so this test reads the source rather than trusting a reviewer.
  const files = readdirSync(join(ROOT, "src")).filter((name) => name.endsWith(".ts"));
  const offending: string[] = [];

  for (const name of files) {
    if (name === "hosts.ts" || name === "env.ts") continue;
    const source = readFileSync(join(ROOT, "src", name), "utf8");
    for (const line of source.split("\n")) {
      // A mention in prose is fine; a read is not.
      const code = line.replace(/\/\/.*$/, "").replace(/^\s*\*.*$/, "");
      if (/GITHUB_API_BASE|GITHUB_OAUTH_BASE|DISCORD_WEBHOOK_BASE/.test(code)) {
        offending.push(`${name}: ${line.trim()}`);
      }
    }
  }

  assert.deepEqual(offending, [], `a host variable is read outside src/hosts.ts:\n${offending.join("\n")}`);
});

test("the write path in particular takes its host from the helper", () => {
  // UPSTREAM_WRITE_TOKEN rides this request, so it is named on its own.
  const source = readFileSync(join(ROOT, "src", "upstream.ts"), "utf8");
  assert.match(source, /githubApiBase\(/, "src/upstream.ts does not use the host helper");
  assert.doesNotMatch(
    source.replace(/\/\/.*$/gm, "").replace(/^\s*\*.*$/gm, ""),
    /GITHUB_API_BASE/,
    "src/upstream.ts reads GITHUB_API_BASE directly",
  );
});
