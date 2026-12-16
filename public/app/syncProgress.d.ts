/**
 * Types for public/app/syncProgress.js, so the node test (under tsconfig.json, which does not
 * allowJs) can import the real browser module and still typecheck. The client program
 * (tsconfig.client.json) typechecks the .js itself.
 */
export declare function syncLabel(percent: number | null | undefined): string;
