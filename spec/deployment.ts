/** A Cloudflare version identifies one upload, even if several installations serve the same release. */
export const DEPLOYMENT_HEADER = 'X-Tasklog-Deployment';
export async function digest(data: BufferSource) {
  const bytes = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}
export const deploymentHash = (versionId: string) => digest(new TextEncoder().encode(versionId));
