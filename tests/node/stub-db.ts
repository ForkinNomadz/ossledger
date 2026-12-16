import type { Env } from "../../src/env.ts";

/**
 * Minimal stand-ins for the Cloudflare bindings. M0's seed touches D1 through
 * `prepare(...).first()` only, so the stub models exactly that and nothing else;
 * it fails loudly if a handler reaches for an unimplemented shape instead of
 * quietly returning undefined.
 */

export interface FakeD1Options {
  /** Row returned by `first()`, or null for "no rows". */
  firstRow?: Record<string, unknown> | null;
  /** When true, `prepare()` throws - models a dead database. */
  throws?: boolean;
}

export interface RecordedQuery {
  sql: string;
}

export interface FakeD1 {
  prepare(sql: string): { first<T>(): Promise<T | null> };
  queries: RecordedQuery[];
}

export function fakeD1(options: FakeD1Options = {}): FakeD1 {
  const queries: RecordedQuery[] = [];
  return {
    queries,
    prepare(sql: string) {
      queries.push({ sql });
      if (options.throws === true) throw new Error("D1_ERROR: simulated database failure");
      return {
        async first<T>(): Promise<T | null> {
          return (options.firstRow ?? null) as T | null;
        },
      };
    },
  };
}

export function fakeEnv(overrides: Partial<Env> = {}, d1: FakeD1 = fakeD1()): Env {
  return {
    DB: d1 as unknown as Env["DB"],
    ENVIRONMENT: "development",
    ENABLE_SPIKE_ROUTES: "0",
    GITHUB_API_BASE: "https://api.github.invalid",
    DEV_USER_GITHUB_ID: "1",
    DEV_USER_LOGIN: "fixture-user",
    OSSLEDGER_TEST_GITHUB_TOKEN: "",
    ...overrides,
  };
}
