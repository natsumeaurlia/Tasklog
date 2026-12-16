/** Compact feeds show the inserted label without fetching diagrams for every row. */
export function commentSnippet(content: string): string {
  return content.replace(/^\[([^\]\r\n]+)\]\(\/diagrams\/[\w-]+\?view=embed(?:&anchor=[\w-]+)?(?:&rev=\d+)?\)$/gm, '図「$1」');
}
