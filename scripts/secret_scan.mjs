#!/usr/bin/env node
/**
 * G1 - secret scan (docs/tech-spec.md gates table; caller: scripts/gate.sh).
 *
 * Walks the working tree and refuses the phase if anything in it looks like a
 * credential. Two rules of the gate itself:
 *   1. It never prints a matched value - only the file, the rule and a mask. A
 *      scanner that echoes secrets turns every CI log into a leak.
 *   2. It exits non-zero on the first run that finds anything, so a planted
 *      secret is proven to fail rather than assumed to.
 *
 * Escape hatch: a line carrying the marker `secret-scan:allow` is skipped, on the
 * understanding that the line says why. It exists for false positives in
 * documentation, not for real keys.
 *
 * Exit: 0 clean, 1 findings.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".wrangler",
  "dist",
  "coverage",
  "__pycache__",
  ".venv",
  "venv",
]);

const SKIP_EXT = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz", ".tar",
  ".woff", ".woff2", ".ttf", ".otf", ".mp3", ".mp4", ".mov", ".wasm", ".so", ".dylib",
  ".sqlite", ".db", ".db3", ".sqlite3",
]);

const MAX_BYTES = 2 * 1024 * 1024;

/** @type {{id: string, description: string, re: RegExp}[]} */
const RULES = [
  {
    id: "github-token",
    description: "GitHub OAuth/app/user token",
    re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g,
  },
  {
    id: "github-fine-grained-token",
    description: "GitHub fine-grained personal access token",
    re: /\bgithub_pat_[A-Za-z0-9]{20,}_[A-Za-z0-9]{20,}\b/g,
  },
  {
    id: "aws-access-key-id",
    description: "AWS access key id",
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  },
  {
    id: "private-key-block",
    description: "PEM private key",
    re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g,
  },
  {
    id: "slack-token",
    description: "Slack token",
    re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  },
  {
    id: "discord-webhook-url",
    description: "Discord webhook URL",
    re: /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[A-Za-z0-9_-]{20,}/g,
  },
  {
    id: "openai-style-key",
    description: "sk- prefixed API key",
    re: /\bsk-[A-Za-z0-9]{20,}\b/g,
  },
  {
    id: "jwt",
    description: "JSON Web Token",
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  {
    id: "credential-assignment",
    description: "credential-looking value assigned to a name containing KEY/TOKEN/SECRET",
    // Matches how secrets actually appear in .dev.vars, .env, wrangler [vars] and YAML:
    //   GITHUB_CLIENT_SECRET=<40 hex>        CLOUDFLARE_API_TOKEN=<40 chars>
    //   client_secret: <40 hex>              TOKEN_KEY_1 = "<base64 32 bytes>"
    // The old rule required the whole name to be "token"/"secret" and required quotes, so
    // all four of those passed. Names are matched anywhere inside the identifier now, and
    // quoting is optional.
    //
    // The value must look like a credential rather than like code: 24 characters or more of
    // one token, with no dot in it. A domain word that happens to contain "token" - a member's
    // `token_status`, an `accessToken = body.access_token` - is not a secret, and treating it
    // as one trains people to silence the gate. A real key is 32 bytes or more and never has a
    // dot in the middle.
    re: /\b([A-Za-z0-9_.-]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_.-]*)\s*[:=]\s*["'`]?([A-Za-z0-9_\-+/=]{24,})["'`]?/gi,
  },
];

const ALLOW_MARKER = "secret-scan:allow";

/**
 * Only the credential-assignment heuristic can be silenced with the marker. A
 * provider-specific shape (GitHub, AWS, Slack, Discord webhook, private key, sk- key,
 * JWT) always fails the gate: those are unambiguous, so a marker there is either a
 * real key with a comment on it or someone silencing the gate.
 */
const ALLOWABLE_RULES = new Set(["credential-assignment"]);

function mask(value) {
  const visible = value.slice(0, 4).replace(/[\r\n]/g, "");
  return `${visible}...(${value.length} chars)`;
}

function isProbablyText(buffer) {
  const probe = buffer.subarray(0, 8000);
  return !probe.includes(0);
}

function walk(dir, files = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const full = join(dir, entry.name);

    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(full, files);
      continue;
    }
    if (!entry.isFile()) continue;

    const dot = entry.name.lastIndexOf(".");
    const ext = dot === -1 ? "" : entry.name.slice(dot).toLowerCase();
    if (SKIP_EXT.has(ext)) continue;
    if (entry.name === "package-lock.json") continue; // hashes only, very noisy
    // `.dev.vars` is the documented local settings file: gitignored, and by design it holds a
    // real encryption key on the machine that runs the app. It is not part of the repository,
    // and `.dev.vars.example` - which IS tracked - is scanned, so a credential cannot be
    // committed through the example.
    if (entry.name === ".dev.vars") continue;
    files.push(full);
  }
  return files;
}

const findings = [];
const allowed = [];
let scanned = 0;

for (const path of walk(ROOT)) {
  let info;
  try {
    info = statSync(path);
  } catch {
    continue;
  }
  if (info.size === 0 || info.size > MAX_BYTES) continue;

  let buffer;
  try {
    buffer = readFileSync(path);
  } catch {
    continue;
  }
  if (!isProbablyText(buffer)) continue;

  scanned += 1;
  const text = buffer.toString("utf8");
  const lines = text.split("\n");

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const markerOnLine = line.includes(ALLOW_MARKER);

    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      let match;
      while ((match = rule.re.exec(line)) !== null) {
        const entry = {
          file: relative(ROOT, path),
          line: i + 1,
          rule: rule.id,
          description: rule.description,
        };

        if (markerOnLine && ALLOWABLE_RULES.has(rule.id)) {
          // Allowed, but never silent: every allowed line is printed with its location.
          allowed.push(entry);
        } else {
          findings.push({ ...entry, masked: mask(match[2] ?? match[0]) });
        }

        if (match[0].length === 0) break;
      }
    }
  }
}

function reportAllowed(stream) {
  if (allowed.length === 0) return;
  stream(`G1 note: ${allowed.length} line(s) silenced by the ${ALLOW_MARKER} marker (listed, never hidden):`);
  for (const entry of allowed) {
    stream(`  ALLOWED ${entry.file}:${entry.line}  [${entry.rule}] ${entry.description}`);
  }
}

if (findings.length === 0) {
  console.log(`G1 secret scan: clean - ${scanned} text files, ${RULES.length} rules, 0 findings`);
  reportAllowed(console.log);
  process.exit(0);
}

console.error(`G1 secret scan: FAIL - ${findings.length} finding(s) across ${scanned} files`);
reportAllowed(console.error);
for (const finding of findings) {
  console.error(
    `  ${finding.file}:${finding.line}  [${finding.rule}] ${finding.description}  value=${finding.masked}`,
  );
}
process.exit(1);
