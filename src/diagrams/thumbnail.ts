import { fitsThumbnail, THUMBNAIL_BYTES, THUMBNAIL_HEIGHT, THUMBNAIL_WIDTH } from '../../spec/diagrams/thumbnail.ts';

export interface PreviewPng {
  blob: Blob;
  width: number;
  height: number;
}

/** Decode the already rendered PNG, never the original scene or its assets. */
export async function thumbnailPng({ blob, width, height }: PreviewPng): Promise<Blob | undefined> {
  if (fitsThumbnail(width, height, blob.size)) return blob;
  if (typeof createImageBitmap === 'undefined') return;
  const canvas = document.createElement('canvas');
  const image = await createImageBitmap(blob);
  try {
    let scale = Math.min(1, THUMBNAIL_WIDTH / width, THUMBNAIL_HEIGHT / height);
    for (;;) {
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const png = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/png'));
      if (!png?.size) return;
      if (png.size <= THUMBNAIL_BYTES) return png;
      if (canvas.width === 1 && canvas.height === 1) return;
      // A photo-heavy page may require fewer pixels. Always resample the
      // original bitmap to avoid accumulating blur on labels.
      scale *= Math.min(0.8, 0.94 * Math.sqrt(THUMBNAIL_BYTES / png.size));
    }
  } finally {
    image.close();
    canvas.width = canvas.height = 0;
  }
}
