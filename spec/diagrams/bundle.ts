// Keep the envelope small enough to validate in memory alongside the decoded scene.
// Larger drawings still use the individual, size-limited blob uploads.
export const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;

// Multipart field headers, boundaries and revision metadata are outside the file budget.
export const MAX_BUNDLE_REQUEST_BYTES = MAX_BUNDLE_BYTES + 128 * 1024;

export function isDiagramBundle(contentType: string | null): boolean {
  return /^multipart\/form-data\s*;/i.test(contentType ?? '');
}
