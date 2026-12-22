import { afterEach, describe, expect, it, vi } from "vitest";
import { V3 } from "../../lib/v3/v3.js";
import { V3_DEPRECATION_WARNING_CODE } from "../../lib/v3/deprecation.js";

describe("v3 deprecation warning", () => {
  afterEach(() => vi.restoreAllMocks());

  it("emits one DeprecationWarning per process, on the first construction", async () => {
    const emitWarning = vi
      .spyOn(process, "emitWarning")
      .mockImplementation(() => {});
    const options = {
      env: "LOCAL",
      disableAPI: true,
      disablePino: true,
    } as const;

    const first = new V3(options);
    const second = new V3(options);
    await Promise.all([first.close(), second.close()]);

    const deprecations = emitWarning.mock.calls.filter(
      ([, opts]) =>
        typeof opts === "object" && opts?.code === V3_DEPRECATION_WARNING_CODE,
    );
    expect(deprecations).toHaveLength(1);
    expect(deprecations[0][0]).toContain(
      "https://docs.stagehand.dev/v4/migrations/v3",
    );
    expect(deprecations[0][1]).toMatchObject({ type: "DeprecationWarning" });
  });
});
