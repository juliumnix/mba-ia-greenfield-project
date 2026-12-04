import { randomInt } from 'crypto';

export const SHORT_ID_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const SHORT_ID_LENGTH = 10;

export function generateShortId(): string {
  let shortId = '';
  for (let i = 0; i < SHORT_ID_LENGTH; i++) {
    shortId += SHORT_ID_ALPHABET[randomInt(0, SHORT_ID_ALPHABET.length)];
  }
  return shortId;
}
