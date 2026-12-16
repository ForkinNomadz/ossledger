/**
 * Types for public/app/router.js, so the node tests (under tsconfig.json, which does not
 * allowJs) can read the page list and the router's own rules. The client program
 * (tsconfig.client.json) typechecks the .js itself.
 */
export type PageKey =
  | "overview"
  | "prs"
  | "work"
  | "pods"
  | "stats"
  | "lessons"
  | "alerts"
  | "how"
  | "settings";

export interface NavEntry {
  key: PageKey;
  label: string;
  icon: string;
}

export declare const NAV: NavEntry[];
export declare const POD_PAGES: { key: string; label: string }[];
export declare const PR_TABS: { key: string; label: string }[];
export declare function parse(hash: string): { page: PageKey; tab: string };
export declare function href(page: PageKey, tab?: string): string;
export declare function hashQuery(hash: string): URLSearchParams;
export declare function pageLabel(page: PageKey): string;
