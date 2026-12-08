import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { base32Decode, base32Encode, Sealer, totp, verifyTotp } from "./crypto.js";

// RFC 6238 appendix B test secret ("12345678901234567890"), 6-digit truncation.
const RFC_SECRET = base32Encode(Buffer.from("12345678901234567890"));

describe("totp", () => {
  it("matches RFC 6238 vectors", () => {
    expect(totp(RFC_SECRET, 59_000)).toBe("287082");
    expect(totp(RFC_SECRET, 1_111_111_109_000)).toBe("081804");
    expect(totp(RFC_SECRET, 2_000_000_000_000)).toBe("279037");
  });

  it("accepts one step of drift and rejects garbage", () => {
    const now = 1_700_000_000_000;
    expect(verifyTotp(RFC_SECRET, totp(RFC_SECRET, now - 30_000), now)).toBe(true);
    expect(verifyTotp(RFC_SECRET, totp(RFC_SECRET, now - 90_000), now)).toBe(false);
    expect(verifyTotp(RFC_SECRET, "12345", now)).toBe(false);
  });

  it("round-trips base32", () => {
    const buf = randomBytes(20);
    expect(base32Decode(base32Encode(buf)).equals(buf)).toBe(true);
  });
});

describe("Sealer", () => {
  const sealer = new Sealer(randomBytes(32).toString("base64"));

  it("seals and opens", () => {
    expect(sealer.open(sealer.seal("secret"))).toBe("secret");
  });

  it("rejects tampering and other keys", () => {
    const sealed = sealer.seal("secret");
    const tampered = `${sealed.slice(0, -2)}AA`;
    expect(sealer.open(tampered)).toBeUndefined();
    expect(new Sealer(randomBytes(32).toString("base64")).open(sealed)).toBeUndefined();
  });

  it("requires a 32-byte key", () => {
    expect(() => new Sealer(randomBytes(16).toString("base64"))).toThrow(/32 bytes/);
  });
});
