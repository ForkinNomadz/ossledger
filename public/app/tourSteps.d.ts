/**
 * Types for public/app/tourSteps.js, so the node test (under tsconfig.json, which does not
 * allowJs) can import the real browser module and still typecheck. The client program
 * (tsconfig.client.json) typechecks the .js itself.
 */
export interface TourStep {
  id: string;
  page: string;
  tab?: string;
  selector: string;
  text: string;
  fallback?: string;
  fallbackSelector?: string;
  tryIt?: { text: string; control: string };
  link?: { label: string; href: string };
}

export interface Tour {
  id: string;
  title: string;
  blurb: string;
  steps: TourStep[];
}

export declare const FALLBACK_TARGET: string;
export declare const APP_WORDS: { word: string; plain: string }[];
export declare const BANNED_TERMS: string[];
export declare const PAGE_OF_TARGET: Record<string, string>;
export declare const TOURS: Tour[];
export declare function tourById(id: string): Tour | undefined;
export declare function allTourSteps(): TourStep[];
export declare function sentenceCount(text: string): number;
export declare function firstUnexplainedWord(steps?: TourStep[]): { step: number; word: string } | null;
export declare function bannedTermUses(steps?: TourStep[]): { step: number; term: string }[];
