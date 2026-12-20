import { describe, expect, it } from "vitest";
import { generateSecureToken } from "./crypto";

describe("generateSecureToken", () => {
  it("returns URL-safe base64 with the expected length for 32 bytes", () => {
    const token = generateSecureToken(32);

    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(token).toHaveLength(43);
  });

  it("generates no collisions across 1,000,000 tokens", () => {
    const tokens = new Set<string>();

    for (let index = 0; index < 1_000_000; index += 1) {
      const token = generateSecureToken(32);
      expect(tokens.has(token)).toBe(false);
      tokens.add(token);
    }
  });

  it("rejects invalid byte counts", () => {
    expect(() => generateSecureToken(0)).toThrow(RangeError);
    expect(() => generateSecureToken(65_537)).toThrow(RangeError);
    expect(() => generateSecureToken(1.5)).toThrow(RangeError);
  });
});
