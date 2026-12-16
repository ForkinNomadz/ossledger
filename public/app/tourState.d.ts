/**
 * Types for public/app/tourState.js, so the node test (under tsconfig.json, which does not
 * allowJs) can import the real browser module and still typecheck. The client program
 * (tsconfig.client.json) typechecks the .js itself.
 */
export declare const TOUR_KEY: string;
export declare const TOUR_DONE: string;
export declare const TOUR_SKIPPED: string;
export declare const TOUR_IDS: readonly ["start", "pod", "turns", "tools"];
export declare function tourKey(id: string): string;
export declare function tourSeen(stored: string | null | undefined): boolean;
export declare function tourStatus(id: string): string | null;
export declare function tourFinished(id: string): boolean;
export declare function shouldAutoStart(state: { stored?: string | null; start?: string | null; page: string; open?: boolean }): boolean;
export declare function stepCounter(index: number, total: number): string;
export declare function progressPercent(index: number, total: number): number;
export declare function readSeen(): string | null;
export declare function readTour(id: string): string | null;
export declare function writeTour(id: string, value: string): void;
export declare function forgetTour(): void;
