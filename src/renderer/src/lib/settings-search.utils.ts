export function matchesSettingsSearch(label: string, keywords: readonly string[] | undefined, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return false;
  return [label, ...(keywords ?? [])].some((term) => term.toLowerCase().includes(needle));
}
