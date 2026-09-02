import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    bin: "src/bin.ts",
  },
  format: ["esm"],
  platform: "node",
  target: "node22",
  // createPlaywrightCompatRuntime is shipped to the browser via
  // Function#toString, so its body must survive the build unmangled.
  minify: false,
  dts: {
    sourcemap: true,
  },
  sourcemap: true,
  outDir: "dist",
});
