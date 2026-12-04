import {
  generateShortId,
  SHORT_ID_ALPHABET,
  SHORT_ID_LENGTH,
} from './short-id.util';

describe('generateShortId', () => {
  it('should generate ids with 10 characters from [A-Za-z0-9] only', () => {
    for (let i = 0; i < 100; i++) {
      const shortId = generateShortId();
      expect(shortId).toHaveLength(SHORT_ID_LENGTH);
      expect(shortId).toMatch(/^[A-Za-z0-9]{10}$/);
      for (const char of shortId) {
        expect(SHORT_ID_ALPHABET).toContain(char);
      }
    }
  });

  it('should not produce duplicates across two large batches', () => {
    const firstBatch = new Set<string>();
    for (let i = 0; i < 5000; i++) {
      firstBatch.add(generateShortId());
    }
    expect(firstBatch.size).toBe(5000);

    const secondBatch = new Set<string>();
    for (let i = 0; i < 5000; i++) {
      secondBatch.add(generateShortId());
    }
    expect(secondBatch.size).toBe(5000);

    const intersection = [...firstBatch].filter((id) => secondBatch.has(id));
    expect(intersection).toHaveLength(0);
  });
});
