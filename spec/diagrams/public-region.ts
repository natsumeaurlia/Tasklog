export type CropRegion = [number, number, number, number];
export const MAX_PUBLIC_SOURCE_PIXELS = 2048 * 2048;
export const MAX_PUBLIC_CROP_PIXELS = 1024 * 1024;

/** Scale stored previews to dimensions the crop renderer can decode. */
export function previewSize(w: number, h: number, scale: number, maxPixels = MAX_PUBLIC_SOURCE_PIXELS) {
  const factor = Math.min(scale, 4096 / w, 4096 / h, Math.sqrt(maxPixels / (w * h)));
  return { width: Math.max(1, Math.floor(w * factor)), height: Math.max(1, Math.floor(h * factor)), factor };
}

// Treat each JSON number as the decimal written on the wire. Adding the
// coordinates as doubles first can round a partial pixel up to a whole one.
function pixelSpan(origin: number, size: number, start: number, length: number, pixels: number) {
  const decimals = [origin, size, start, length].map((value) => {
    const [coefficient, exponent = '0'] = value.toString().split('e');
    const fraction = coefficient.split('.')[1]?.length ?? 0;
    return { integer: BigInt(coefficient.replace('.', '')), power: Number(exponent) - fraction };
  });
  const base = Math.min(...decimals.map((d) => d.power));
  const [offset, span, point, extent] = decimals.map(({ integer, power }) => integer * 10n ** BigInt(power - base));
  const left = point - offset;
  const right = left + extent;
  if (left < 0n || right > span) return null;
  const count = BigInt(pixels);
  const from = Number((left * count + span - 1n) / span);
  const to = Number((right * count) / span);
  return from < to ? { from, length: to - from } : null;
}

/** A fractional selection never includes a boundary pixel lying partly outside it. */
export function insidePixels(bounds: CropRegion, pixelWidth: number, pixelHeight: number, region: CropRegion) {
  const [ox, oy, width, height] = bounds;
  const [x, y, w, h] = region;
  if (
    !bounds.every(Number.isFinite) ||
    !region.every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    w <= 0 ||
    h <= 0 ||
    !Number.isSafeInteger(pixelWidth) ||
    !Number.isSafeInteger(pixelHeight) ||
    pixelWidth < 1 ||
    pixelHeight < 1
  )
    return null;
  const horizontal = pixelSpan(ox, width, x, w, pixelWidth);
  const vertical = pixelSpan(oy, height, y, h, pixelHeight);
  if (!horizontal || !vertical || (horizontal.length === pixelWidth && vertical.length === pixelHeight)) return null;
  return { left: horizontal.from, top: vertical.from, width: horizontal.length, height: vertical.length };
}
