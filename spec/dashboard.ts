export const DASHBOARD_PAGE_SIZE = 50;

/** Keep the same Unicode case conversion on a complete local page and on the Worker. */
export function dashboardIssueMatcher(query: string) {
  const needle = query.trim().toLowerCase();
  return (key: string, summary: string) => (key + ' ' + summary).toLowerCase().includes(needle);
}
