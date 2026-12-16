/** Labels are stored as JSON text; anything that is not a string array is no labels. */
export function parseIssueLabels(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((label): label is string => typeof label === "string") : [];
  } catch {
    return [];
  }
}
