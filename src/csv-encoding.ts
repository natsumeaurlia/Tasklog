/** Decodes CSV bytes as UTF-8, falling back to Shift_JIS only when the bytes are not valid UTF-8. */
export function decodeCsvBytes(bytes: ArrayBuffer | Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch (err) {
    if (err instanceof TypeError) return new TextDecoder('shift_jis').decode(bytes);
    throw err;
  }
}
