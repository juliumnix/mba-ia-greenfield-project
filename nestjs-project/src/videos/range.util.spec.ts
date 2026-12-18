import { parseRangeHeader } from './range.util';

describe('parseRangeHeader', () => {
  const TOTAL = 1000;

  it('returns full when no header is present', () => {
    expect(parseRangeHeader(undefined, TOTAL)).toBe('full');
    expect(parseRangeHeader('', TOTAL)).toBe('full');
  });

  it('parses a closed range', () => {
    expect(parseRangeHeader('bytes=0-99', TOTAL)).toEqual({
      start: 0,
      end: 99,
    });
    expect(parseRangeHeader('bytes=500-999', TOTAL)).toEqual({
      start: 500,
      end: 999,
    });
  });

  it('parses an open-ended range through the end of the resource', () => {
    expect(parseRangeHeader('bytes=900-', TOTAL)).toEqual({
      start: 900,
      end: 999,
    });
  });

  it('parses a suffix range', () => {
    expect(parseRangeHeader('bytes=-100', TOTAL)).toEqual({
      start: 900,
      end: 999,
    });
  });

  it('returns the whole resource when the suffix covers it', () => {
    expect(parseRangeHeader('bytes=-1000', TOTAL)).toEqual({
      start: 0,
      end: 999,
    });
    expect(parseRangeHeader('bytes=-5000', TOTAL)).toEqual({
      start: 0,
      end: 999,
    });
  });

  it('clamps an end beyond the total size', () => {
    expect(parseRangeHeader('bytes=900-5000', TOTAL)).toEqual({
      start: 900,
      end: 999,
    });
  });

  it('returns unsatisfiable when the start is beyond the total size', () => {
    expect(parseRangeHeader('bytes=1000-', TOTAL)).toBe('unsatisfiable');
    expect(parseRangeHeader('bytes=5000-6000', TOTAL)).toBe('unsatisfiable');
  });

  it('returns unsatisfiable when the end precedes the start', () => {
    expect(parseRangeHeader('bytes=500-100', TOTAL)).toBe('unsatisfiable');
  });

  it('returns unsatisfiable for malformed headers', () => {
    expect(parseRangeHeader('bytes=', TOTAL)).toBe('unsatisfiable');
    expect(parseRangeHeader('bytes=-', TOTAL)).toBe('unsatisfiable');
    expect(parseRangeHeader('bytes=-0', TOTAL)).toBe('unsatisfiable');
    expect(parseRangeHeader('items=0-99', TOTAL)).toBe('unsatisfiable');
    expect(parseRangeHeader('bytes=0-99,200-299', TOTAL)).toBe('unsatisfiable');
    expect(parseRangeHeader('bytes=abc-def', TOTAL)).toBe('unsatisfiable');
  });
});
