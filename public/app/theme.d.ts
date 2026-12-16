/**
 * Types for public/app/theme.js, so the node test (under tsconfig.json, which does not allowJs)
 * can import the real browser module and still typecheck. The client program
 * (tsconfig.client.json) typechecks the .js itself.
 */
export type ThemeName = "riso" | "ember" | "tide";
export type Mode = "dark" | "light";

export declare const THEMES: Record<string, { title: string; blurb: string; mode: Mode; swatch: string }>;
export declare function currentVariant(): string;
export declare function currentMode(): Mode;
export declare function paint(): { variant: string; mode: Mode };
export declare function setVariant(variant: string): { variant: string; mode: Mode };
export declare function applyAccountAppearance(appearance: { variant: string; mode: string } | null): boolean;
export declare function deviceAppearance(): { variant: string; mode: Mode };
export declare function setMode(mode: Mode): { variant: string; mode: Mode };
export declare function toggleMode(): Mode;
