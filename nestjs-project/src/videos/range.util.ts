/**
 * Parses an HTTP `Range` header against a known total size.
 *
 * Supported forms (single range only, per RFC 9110 §14.1.2):
 * - `bytes=start-end` (end clamped to `totalSize - 1`)
 * - `bytes=start-` (open-ended, through the end of the resource)
 * - `bytes=-suffix` (the last `suffix` bytes; the whole resource when
 *   `suffix >= totalSize`)
 *
 * Returns `'full'` when no header is present, `'unsatisfiable'` for a
 * malformed header or a range outside the resource, and `{ start, end }`
 * (inclusive bounds) otherwise.
 */
export type ParsedRange =
  | { start: number; end: number }
  | 'full'
  | 'unsatisfiable';

export function parseRangeHeader(
  range: string | undefined,
  totalSize: number,
): ParsedRange {
  if (range === undefined || range.trim() === '') {
    return 'full';
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (!match) {
    return 'unsatisfiable';
  }
  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') {
    return 'unsatisfiable';
  }
  if (totalSize <= 0) {
    return 'unsatisfiable';
  }

  if (startStr === '') {
    // Suffix range: bytes=-N.
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix === 0) {
      return 'unsatisfiable';
    }
    if (suffix >= totalSize) {
      return { start: 0, end: totalSize - 1 };
    }
    return { start: totalSize - suffix, end: totalSize - 1 };
  }

  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start >= totalSize) {
    return 'unsatisfiable';
  }
  if (endStr === '') {
    return { start, end: totalSize - 1 };
  }
  const end = Number(endStr);
  if (!Number.isSafeInteger(end) || end < start) {
    return 'unsatisfiable';
  }
  return { start, end: Math.min(end, totalSize - 1) };
}
