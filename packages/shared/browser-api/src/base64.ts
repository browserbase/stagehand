const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const PADDING = 0x3d;
const INVALID = 0xff;

const DECODE_TABLE = (() => {
  const table = new Uint8Array(128).fill(INVALID);
  for (let index = 0; index < ALPHABET.length; index += 1) {
    table[ALPHABET.charCodeAt(index)] = index;
  }
  return table;
})();

function sextet(value: string, index: number): number {
  const code = value.charCodeAt(index);
  return code < 128 ? DECODE_TABLE[code]! : INVALID;
}

/**
 * Decodes canonical, padded base64: rejects characters outside the standard
 * alphabet, missing or misplaced padding, and non-zero unused trailing bits.
 */
export function decodeBase64(value: string, source: string): Uint8Array {
  const invalid = () => new Error(`${source} returned invalid base64`);
  if (value.length % 4 !== 0) {
    throw invalid();
  }
  if (value.length === 0) {
    return new Uint8Array(0);
  }

  const padding =
    value.charCodeAt(value.length - 1) !== PADDING
      ? 0
      : value.charCodeAt(value.length - 2) === PADDING
        ? 2
        : 1;
  const bytes = new Uint8Array((value.length / 4) * 3 - padding);
  const fullEnd = padding === 0 ? value.length : value.length - 4;

  let offset = 0;
  for (let index = 0; index < fullEnd; index += 4) {
    const a = sextet(value, index);
    const b = sextet(value, index + 1);
    const c = sextet(value, index + 2);
    const d = sextet(value, index + 3);
    if ((a | b | c | d) > 63) {
      throw invalid();
    }
    const chunk = (a << 18) | (b << 12) | (c << 6) | d;
    bytes[offset] = chunk >> 16;
    bytes[offset + 1] = (chunk >> 8) & 0xff;
    bytes[offset + 2] = chunk & 0xff;
    offset += 3;
  }

  if (padding > 0) {
    const a = sextet(value, fullEnd);
    const b = sextet(value, fullEnd + 1);
    if ((a | b) > 63) {
      throw invalid();
    }
    if (padding === 2) {
      if ((b & 0x0f) !== 0) {
        throw invalid();
      }
      bytes[offset] = (a << 2) | (b >> 4);
    } else {
      const c = sextet(value, fullEnd + 2);
      if (c > 63 || (c & 0x03) !== 0) {
        throw invalid();
      }
      bytes[offset] = (a << 2) | (b >> 4);
      bytes[offset + 1] = ((b & 0x0f) << 4) | (c >> 2);
    }
  }
  return bytes;
}
