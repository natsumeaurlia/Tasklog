import { isPrimitive } from 'es-toolkit';

export const isScalar = (value: unknown) => isPrimitive(value) && typeof value !== 'symbol';

export const asText = (value: unknown): string => (isScalar(value) ? String(value ?? '') : '');

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Read only fields present in the response, including array indices. */
export function dig(value: unknown, ...keys: (string | number)[]): unknown {
  for (const key of keys) {
    if (typeof value !== 'object' || value === null || !Object.hasOwn(value, key)) return undefined;
    value = Reflect.get(value, key);
  }
  return value;
}
