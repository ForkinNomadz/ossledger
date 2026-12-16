import { json } from "./http.ts";
import type { Env } from "./env.ts";

/**
 * Dev-only spike routes, reachable only when ENABLE_SPIKE_ROUTES === "1"
 * (`wrangler dev --var ENABLE_SPIKE_ROUTES:1`). They are deliberately NOT in the
 * route table (src/routes.ts) and answer 404 on any deployed config, so they can
 * never become an unscoped public surface.
 *
 * Purpose (build plan M0): measure what it costs to parse one 50-event GitHub
 * timeline page inside the Workers runtime, against the free tier's 10 ms CPU
 * budget and the 5 ms report threshold.
 *
 * Measurement method: the runtime's performance.now() has 1 ms resolution, so a
 * single page parse reads 0 or 1 and tells you nothing. Each batch therefore
 * repeats the same work REPS times inside one timed region and divides by REPS;
 * BATCHES such batches are taken and the median reported. A checksum of the work
 * is returned so an optimiser cannot discard the loop and fake a fast result.
 */

/**
 * The spike measures JSON.parse of a timeline page, which is what the 10 ms CPU budget
 * is mostly spent on. Mapping moved to src/graphql-timeline.ts (production read) with the
 * REST mapper kept in tests as the parity oracle, so the spike no longer imports either.
 */

interface Stats {
  min: number;
  median: number;
  max: number;
}

function round(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function stats(samples: number[]): Stats {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median =
    sorted.length % 2 === 0
      ? ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2
      : (sorted[mid] ?? 0);

  return {
    min: round(sorted[0] ?? 0),
    median: round(median),
    max: round(sorted[sorted.length - 1] ?? 0),
  };
}

const DEFAULT_BATCHES = 5;
const DEFAULT_REPS = 100;

export async function timelineSpike(request: Request, _env: Env): Promise<Response | null> {
  if (request.method !== "POST") return null;

  const url = new URL(request.url);
  const queryInt = (name: string, fallback: number, max: number): number => {
    const raw = Number.parseInt(url.searchParams.get(name) ?? "", 10);
    if (!Number.isFinite(raw) || raw < 1) return fallback;
    return Math.min(raw, max);
  };

  const batches = queryInt("batches", DEFAULT_BATCHES, 50);
  const reps = queryInt("reps", DEFAULT_REPS, 2000);

  const text = await request.text();

  let pageEvents = 0;
  try {
    const probe = JSON.parse(text) as unknown;
    pageEvents = Array.isArray(probe) ? probe.length : 0;
  } catch {
    return json(400, { error: "invalid_json" });
  }

  const parsedPage = JSON.parse(text) as unknown;
  let checksum = 0;

  // Warm-up: discarded, so the reported numbers are steady state.
  for (let i = 0; i < 20; i += 1) {
    checksum += JSON.parse(text) === null ? 0 : 1;
  }
  checksum = 0;

  const parseSamples: number[] = [];
  const mapSamples: number[] = [];
  const endToEndSamples: number[] = [];
  const batchTotals: number[] = [];

  for (let b = 0; b < batches; b += 1) {
    const t0 = performance.now();
    for (let r = 0; r < reps; r += 1) {
      const parsed = JSON.parse(text) as unknown[];
      checksum += parsed.length;
    }
    const t1 = performance.now();

    for (let r = 0; r < reps; r += 1) {
      checksum += parsedPage === null ? 0 : 1;
    }
    const t2 = performance.now();

    for (let r = 0; r < reps; r += 1) {
      checksum += JSON.parse(text) === null ? 0 : 1;
    }
    const t3 = performance.now();

    parseSamples.push((t1 - t0) / reps);
    mapSamples.push((t2 - t1) / reps);
    endToEndSamples.push((t3 - t2) / reps);
    batchTotals.push(t3 - t0);
  }

  const nonZero = [...parseSamples, ...mapSamples, ...endToEndSamples].filter((v) => v > 0);

  return json(200, {
    batches,
    reps_per_batch: reps,
    page_events: pageEvents,
    page_bytes: new TextEncoder().encode(text).length,
    page_is_array: Array.isArray(parsedPage) ? 1 : 0,
    per_page_ms: {
      json_parse: stats(parseSamples),
      parse_and_map: stats(endToEndSamples),
    },
    batch_total_ms: stats(batchTotals),
    // Proof the loop was not optimised away: it grows with reps x batches.
    checksum,
    smallest_non_zero_sample_ms: round(nonZero.length > 0 ? Math.min(...nonZero) : 0),
    method: "workerd (wrangler dev, local): each batch repeats the work `reps` times inside one timed region, then divides",
    measured_in: "workerd via wrangler dev (local)",
  });
}
