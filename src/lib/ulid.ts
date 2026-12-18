import { randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const ULID_REGEX = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

/**
 * Generates a standard 26-character Crockford Base32 ULID matching ^[0-7][0-9A-HJKMNP-TV-Z]{25}$.
 */
export function generateUlid(nowMs: number = Date.now()): string {
  if (!Number.isFinite(nowMs) || nowMs < 0 || nowMs > 0xffffffffffff) {
    throw new RangeError('ULID timestamp out of 48-bit range');
  }

  let time = Math.floor(nowMs);
  const timeChars = new Array<string>(10);
  for (let i = 9; i >= 0; i -= 1) {
    timeChars[i] = CROCKFORD[time % 32];
    time = Math.floor(time / 32);
  }

  // 80 bits of randomness encoded into 16 Crockford Base32 characters
  const bytes = randomBytes(10);
  const randChars = new Array<string>(16);
  let buffer = 0;
  let bits = 0;
  let index = 0;

  for (const byte of bytes) {
    buffer = (buffer << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      randChars[index++] = CROCKFORD[(buffer >>> bits) & 31];
    }
  }

  return `${timeChars.join('')}${randChars.join('')}`;
}

export function isValidUlid(value: string): boolean {
  return ULID_REGEX.test(value);
}
