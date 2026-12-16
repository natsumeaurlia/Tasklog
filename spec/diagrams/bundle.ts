// Keep the envelope small enough to validate in memory alongside the decoded scene.
// Larger drawings still use the individual, size-limited blob uploads.
export const MAX_BUNDLE_BYTES = 4 * 1024 * 1024;
