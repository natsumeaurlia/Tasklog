/** A direct import can lose the response containing its project ID. Bind the receipt on Home to the
 * ID assigned by the server, so copying that page to another project cannot redirect a retry. */
export async function importReceipt(requestId: string, projectId: number): Promise<string> {
  const bytes = new TextEncoder().encode(`tasklog-import:${projectId}:${requestId}`);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `移行 ID: ${hash}`;
}
