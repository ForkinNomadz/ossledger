/**
 * Types for public/app/pages/pods.js, so the node tests (under tsconfig.json, which does not
 * allowJs) can read the tab list and the four feature cards as data. The client program
 * (tsconfig.client.json) typechecks the .js itself.
 */
export interface PodTab {
  key: string;
  label: string;
  lead: string;
}

export interface PodFeature {
  key: string;
  title: string;
  body: string;
  example: string;
}

export declare const POD_TABS: PodTab[];
export declare const POD_FEATURES: PodFeature[];
export declare function render(payload: unknown, ctx: { reload: () => void; role?: string }): HTMLElement[];
