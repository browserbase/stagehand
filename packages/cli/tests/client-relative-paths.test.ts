import { resolve } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

const { runDriverCommandFromFlags } = vi.hoisted(() => ({
  runDriverCommandFromFlags: vi.fn(),
}));

vi.mock("../src/lib/driver/command-cli.js", () => ({
  driverCommandFlags: {},
  parseClip: () => undefined,
  runDriverCommandFromFlags,
}));

import Screenshot from "../src/commands/screenshot.js";
import Upload from "../src/commands/upload.js";

function createCommand<T extends object>(Command: { prototype: T }, parsed: unknown): T {
  const cmd = Object.create(Command.prototype) as T;
  vi.spyOn(cmd as unknown as { parse: () => Promise<unknown> }, "parse").mockResolvedValue(parsed);
  return cmd;
}

describe("screenshot and upload send the daemon paths resolved against the caller's directory", () => {
  beforeEach(() => {
    runDriverCommandFromFlags.mockReset();
    runDriverCommandFromFlags.mockResolvedValue(undefined);
  });

  it("resolves screenshot --path", async () => {
    const flags = { path: "shots/page.png" };
    await createCommand(Screenshot, { flags }).run();

    expect(runDriverCommandFromFlags).toHaveBeenCalledWith(
      "screenshot",
      expect.objectContaining({ path: resolve("shots/page.png") }),
      flags,
    );
  });

  it("keeps an absolute screenshot --path unchanged", async () => {
    const path = resolve("/tmp/page.png");
    await createCommand(Screenshot, { flags: { path } }).run();

    expect(runDriverCommandFromFlags).toHaveBeenCalledWith(
      "screenshot",
      expect.objectContaining({ path }),
      { path },
    );
  });

  it("resolves the upload file argument and each --file", async () => {
    const flags = { file: ["../two.png", "/tmp/three.png"] };
    await createCommand(Upload, { args: { file: "./resume.pdf", selector: "@0-4" }, flags }).run();

    expect(runDriverCommandFromFlags).toHaveBeenCalledWith(
      "upload",
      {
        files: [resolve("./resume.pdf"), resolve("../two.png"), resolve("/tmp/three.png")],
        selector: "@0-4",
      },
      flags,
    );
  });
});
