import { createHash, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { decodeBase64 } from "../src/base64.js";

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("decodeBase64", () => {
  it.each([0, 1, 2, 3, 4, 5, 255, 256, 257])("round-trips %i random bytes", (length) => {
    const bytes = randomBytes(length);
    expect(decodeBase64(bytes.toString("base64"), "test")).toStrictEqual(new Uint8Array(bytes));
  });

  it("decodes every byte value", () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, index) => index);
    expect(decodeBase64(Buffer.from(bytes).toString("base64"), "test")).toStrictEqual(bytes);
  });

  it.each([5, 20])("decodes a %i MiB payload", (mib) => {
    const bytes = randomBytes(mib * 1024 * 1024 + 1);
    const decoded = decodeBase64(bytes.toString("base64"), "test");
    expect(decoded.byteLength).toBe(bytes.byteLength);
    expect(sha256(decoded)).toBe(sha256(bytes));
  });

  it.each([
    ["length not a multiple of 4", "QUJD="],
    ["missing padding", "QQ"],
    ["character outside the alphabet", "QU*D"],
    ["url-safe alphabet", "-_-_"],
    ["whitespace", "QUJD\nQUJD"],
    ["non-ASCII character", "QUJ\u00e9"],
    ["padding in the middle", "QQ==QUJD"],
    ["padding before the final quad's tail", "Q=JD"],
    ["three padding characters", "Q==="],
    ["only padding", "===="],
    ["padding then data in final quad", "QQ=A"],
    ["non-zero unused bits with two padding characters", "QR=="],
    ["non-zero unused bits with one padding character", "QUF="],
  ])("rejects %s", (_name, value) => {
    expect(() => decodeBase64(value, "response.body")).toThrow(
      "response.body returned invalid base64",
    );
  });

  it("rejects an invalid character at the end of a large payload", () => {
    const prefix = randomBytes(5 * 1024 * 1024 + 1).toString("base64");
    expect(prefix).not.toContain("=");
    const value = `${prefix}QU*D`;
    expect(() => decodeBase64(value, "test")).toThrow("test returned invalid base64");
  });
});
