import { describe, expect, it } from "vitest";
import { z } from "zod/v4";
import { deserializeError, serializeError } from "../sandbox/runMessages.js";

// Errors cross the run page -> run host -> service worker hops as plain data. This pins what
// survives: name, message and stack, plus validation issues so a ZodError stays a ZodError.
const roundTrip = (error: unknown) => deserializeError(structuredClone(serializeError(error)));

describe("run message error serialization", () => {
  it("keeps name, message and stack", () => {
    const original = new RangeError("out of range");
    const restored = roundTrip(original);
    expect(restored).toBeInstanceOf(Error);
    expect(restored).toMatchObject({ name: "RangeError", message: "out of range" });
    expect(restored.stack).toBe(original.stack);
  });

  it("restores a ZodError with its issues", () => {
    const result = z.object({ url: z.string() }).safeParse({ url: 1 });
    if (result.success) throw new Error("expected a validation failure");
    const restored = roundTrip(result.error);
    expect(restored).toBeInstanceOf(z.ZodError);
    expect((restored as z.ZodError).issues).toEqual(result.error.issues);
    expect(restored.message).toBe(result.error.message);
  });

  it("drops cause and custom fields, which never reached the SDK either", () => {
    const original = Object.assign(new Error("outer", { cause: new Error("inner") }), { code: 7 });
    const restored = roundTrip(original);
    expect(restored.cause).toBeUndefined();
    expect((restored as { code?: unknown }).code).toBeUndefined();
  });

  it("keeps a role-match failure's phase, which decides whether the facade retries", () => {
    const original = Object.assign(new Error("Role matching failed: context destroyed"), {
      name: "RoleMatchEvaluationError",
      phase: "resolve",
    });
    expect(roundTrip(original)).toMatchObject({
      name: "RoleMatchEvaluationError",
      phase: "resolve",
    });
    const invalid = Object.assign(new Error("x"), { phase: "elsewhere" });
    expect((roundTrip(invalid) as { phase?: unknown }).phase).toBeUndefined();
  });

  it("serializes non-Error throws as messages", () => {
    expect(roundTrip("plain")).toMatchObject({ name: "Error", message: "plain" });
  });
});
