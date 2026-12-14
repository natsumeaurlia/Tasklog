/** Limits for the private PNG used in Markdown. The detail image stays unchanged. */
export const THUMBNAIL_WIDTH = 640;
export const THUMBNAIL_HEIGHT = 1280;
export const THUMBNAIL_BYTES = 150_000;

export function fitsThumbnail(width: number, height: number, bytes: number) {
  return width <= THUMBNAIL_WIDTH && height <= THUMBNAIL_HEIGHT && bytes <= THUMBNAIL_BYTES;
}
