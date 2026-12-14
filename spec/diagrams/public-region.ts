export type CropRegion = [number, number, number, number];
export const MAX_PUBLIC_SOURCE_PIXELS = 2048 * 2048;
export const MAX_PUBLIC_CROP_PIXELS = 1024 * 1024;

/** A fractional selection never includes a boundary pixel lying partly outside it. */
export function insidePixels(bounds: CropRegion, pixelWidth: number, pixelHeight: number, region: CropRegion) {
  const [ox, oy, width, height] = bounds;
  const [x, y, w, h] = region;
  if (!region.every(Number.isFinite) || w <= 0 || h <= 0 || x < ox || y < oy || x + w > ox + width || y + h > oy + height) return null;
  const left = Math.ceil(((x - ox) * pixelWidth) / width);
  const top = Math.ceil(((y - oy) * pixelHeight) / height);
  const right = Math.floor(((x + w - ox) * pixelWidth) / width);
  const bottom = Math.floor(((y + h - oy) * pixelHeight) / height);
  if (left < 0 || right > pixelWidth || top < 0 || bottom > pixelHeight || left >= right || top >= bottom) return null;
  if ((right - left) * (bottom - top) === pixelWidth * pixelHeight) return null;
  return { left, top, width: right - left, height: bottom - top };
}
