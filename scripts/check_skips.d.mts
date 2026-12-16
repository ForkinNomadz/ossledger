export interface Skip {
  test: string;
  reason: string;
}
export function readAllowList(text: string): string[];
export function findSkips(log: string): Skip[];
export function unallowedSkips(skips: Skip[], allowed: string[]): Skip[];
export function declaredSkips(log: string): number;
