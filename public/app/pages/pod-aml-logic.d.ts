/**
 * Types for public/app/pages/pod-aml-logic.js, so the node tests (under tsconfig.json, which does
 * not allowJs) can call the three pure rules directly. The client program typechecks the .js.
 */
export interface FoldEvent {
  login: string;
  kind: string;
  repo: string;
}
export function foldRuns<T extends FoldEvent>(events: T[]): T[][];
export function compareNote(measure: "merged" | "opened" | "rate" | "median"): string;
export function compareValue(member: any, measure: "merged" | "opened" | "rate" | "median"): number | null;
export function compareSort(members: any[], measure: "merged" | "opened" | "rate" | "median"): any[];
export function seasonSort(members: any[], sort: "total" | "won" | "streak"): any[];
