# browse

## 0.12.1

### Patch Changes

- [#3690](https://github.com/browserbase/stagehand/pull/3690) [`9a9fc71`](https://github.com/browserbase/stagehand/commit/9a9fc71a9f0bebb43f7bc5581aaa11a594fc062f) Thanks [@seanmcguire12](https://github.com/seanmcguire12)! - Update `cross-spawn` to 7.1.2 and `ws` to 8.23.2 to pick up security fixes.

- [#3583](https://github.com/browserbase/stagehand/pull/3583) [`496c9f6`](https://github.com/browserbase/stagehand/commit/496c9f6d02868ba72ad8540fd14fd45475f0b735) Thanks [@raunakpandey1](https://github.com/raunakpandey1)! - Fix `browse open` navigation to bracketed IPv6 addresses without a URL scheme.

- [#3716](https://github.com/browserbase/stagehand/pull/3716) [`91e76ec`](https://github.com/browserbase/stagehand/commit/91e76ec66e85160191e409384499a00bb8f7c76e) Thanks [@charlypoly](https://github.com/charlypoly)! - Show the missing API key message, with where to get a key, when `browse open --remote` runs without `BROWSERBASE_API_KEY`.

- [#3630](https://github.com/browserbase/stagehand/pull/3630) [`cd950a4`](https://github.com/browserbase/stagehand/commit/cd950a447f45f587147454b1507352e769a9467e) Thanks [@tomtommyyuan](https://github.com/tomtommyyuan)! - Fix `browse screenshot shot.png` and similar commands reporting an unknown command instead of an unexpected argument.

- [#3515](https://github.com/browserbase/stagehand/pull/3515) [`b3391cd`](https://github.com/browserbase/stagehand/commit/b3391cdbf264ae20818e4f1fc623cb61b2246a71) Thanks [@shrey150](https://github.com/shrey150)! - classify page-level failures with stable error codes instead of reporting unexpected

- [#3512](https://github.com/browserbase/stagehand/pull/3512) [`f7d7037`](https://github.com/browserbase/stagehand/commit/f7d70374bbc040c55f77fe58601584354e451593) Thanks [@shrey150](https://github.com/shrey150)! - accept bare hostnames in `browse open` (e.g. `example.com` instead of `https://example.com`)

- [#3577](https://github.com/browserbase/stagehand/pull/3577) [`bbdaf94`](https://github.com/browserbase/stagehand/commit/bbdaf94a6ff09f98ea7c4df82f7c92f1f8b9f2d9) Thanks [@embrace897](https://github.com/embrace897)! - Prefix bare-host URLs with a scheme in `browse tab new` to match `browse open`

- [#3711](https://github.com/browserbase/stagehand/pull/3711) [`d6d76ba`](https://github.com/browserbase/stagehand/commit/d6d76ba5714534881b3855f78f246c2244fbd78f) Thanks [@seanmcguire12](https://github.com/seanmcguire12)! - Show the README on the npm package page

- [#3534](https://github.com/browserbase/stagehand/pull/3534) [`122a397`](https://github.com/browserbase/stagehand/commit/122a397273767f59251c0d7bf3448d3b04369751) Thanks [@sharvaribrowserbase](https://github.com/sharvaribrowserbase)! - Add `browse functions delete` and `browse functions recover` to soft-delete a Function and recover it within seven days.

- [#3568](https://github.com/browserbase/stagehand/pull/3568) [`2290e72`](https://github.com/browserbase/stagehand/commit/2290e72aeecea208ca9fe11c941c74b4480326f4) Thanks [@seanmcguire12](https://github.com/seanmcguire12)! - bump stagehand dependency to 4.5.0

## 0.12.0

### Minor Changes

- [#3482](https://github.com/browserbase/stagehand/pull/3482) [`8901460`](https://github.com/browserbase/stagehand/commit/8901460d69e2aef8eb639daa0b2dda3fe2e47a8f) Thanks [@suyashguptasg](https://github.com/suyashguptasg)! - Add `--size regular|large|xlarge` to `browse cloud sessions create` to select the browser size.

- [#3499](https://github.com/browserbase/stagehand/pull/3499) [`a5a19ea`](https://github.com/browserbase/stagehand/commit/a5a19ea322db73d235055c659520e0bc9ed2d497) Thanks [@shrey150](https://github.com/shrey150)! - Remove deprecated `browse cloud contexts update`; context uploads are no longer supported.

### Patch Changes

- [#3450](https://github.com/browserbase/stagehand/pull/3450) [`c118e9c`](https://github.com/browserbase/stagehand/commit/c118e9c27064febc7fa2d1bfa21e48e88517a941) Thanks [@shrey150](https://github.com/shrey150)! - Add `browse discord` command to open the Stagehand Discord in your system browser

- [#3473](https://github.com/browserbase/stagehand/pull/3473) [`0f9a64c`](https://github.com/browserbase/stagehand/commit/0f9a64c141d929b0595b4d909d89fb02e37c1ca4) Thanks [@github-actions](https://github.com/apps/github-actions)! - fix the CLI printing replacement characters when a daemon reply splits a multi-byte character across socket chunks

- [#3451](https://github.com/browserbase/stagehand/pull/3451) [`902e91b`](https://github.com/browserbase/stagehand/commit/902e91b57176005711d324b8b545b0afa8919866) Thanks [@shrey150](https://github.com/shrey150)! - Add Discord and GitHub links to root help footer and support hints on unexpected errors

- [#3481](https://github.com/browserbase/stagehand/pull/3481) [`ebf15c8`](https://github.com/browserbase/stagehand/commit/ebf15c84ee89a011515dc67605a76f4233988a2c) Thanks [@shrey150](https://github.com/shrey150)! - Add search filtering options and migrate cloud commands to the Browserbase SDK.

## 0.11.4

### Patch Changes

- [#3426](https://github.com/browserbase/stagehand/pull/3426) [`f93e6d1`](https://github.com/browserbase/stagehand/commit/f93e6d1612d5ff0e7122794e72fd689336e0fdab) Thanks [@seanmcguire12](https://github.com/seanmcguire12)! - Report an error when an active browser session disconnects during command startup instead of automatically starting a replacement.

- [#3379](https://github.com/browserbase/stagehand/pull/3379) [`73fdba0`](https://github.com/browserbase/stagehand/commit/73fdba0fe6adcd9d032c81bd5e7d83b890a5a1ef) Thanks [@seanmcguire12](https://github.com/seanmcguire12)! - remove unused deepmerge dependency

- [#3330](https://github.com/browserbase/stagehand/pull/3330) [`dc8eb40`](https://github.com/browserbase/stagehand/commit/dc8eb408c461e1c3421fbbc452fa3b189146da91) Thanks [@seanmcguire12](https://github.com/seanmcguire12)! - bump zod to 4.6.6

- [#3289](https://github.com/browserbase/stagehand/pull/3289) [`aa67fee`](https://github.com/browserbase/stagehand/commit/aa67fee03ef7b899f9f505350e6410d207496450) Thanks [@shrey150](https://github.com/shrey150)! - Add `--stagehand` flag to `browse cloud extensions upload`.

- [#3439](https://github.com/browserbase/stagehand/pull/3439) [`2fe947c`](https://github.com/browserbase/stagehand/commit/2fe947c01c828279a5df0234f0100f9750bc3b9e) Thanks [@github-actions](https://github.com/apps/github-actions)! - Make `browse doctor` fail and show the cause when the session's last browser start failed

- [#3400](https://github.com/browserbase/stagehand/pull/3400) [`ce298c6`](https://github.com/browserbase/stagehand/commit/ce298c60bd7e617e38d67db8db7d34de9d37cd18) Thanks [@seanmcguire12](https://github.com/seanmcguire12)! - Add token validation to internal local Functions runtime requests

- [#3408](https://github.com/browserbase/stagehand/pull/3408) [`6a56cbb`](https://github.com/browserbase/stagehand/commit/6a56cbb9ddb8b3e4e7339f6370a379977c3ebbab) Thanks [@seanmcguire12](https://github.com/seanmcguire12)! - Fix Windows package-manager command launching for Functions and templates, and terminate child processes when skill installation times out.

- [#3391](https://github.com/browserbase/stagehand/pull/3391) [`3fbda6b`](https://github.com/browserbase/stagehand/commit/3fbda6b67d45f140e8338ed5afc6b0c84d3ced44) Thanks [@seanmcguire12](https://github.com/seanmcguire12)! - Validate daemon directory locations before connecting to a session.

## 0.11.3

### Patch Changes

- [#3273](https://github.com/browserbase/stagehand/pull/3273) [`10e0bd8`](https://github.com/browserbase/stagehand/commit/10e0bd848b9a6af4a206f0da0443b8723553639c) Thanks [@shrey150](https://github.com/shrey150)! - Require Node.js 22.18+ for Browse CLI.

## 0.11.2

### Patch Changes

- [#3139](https://github.com/browserbase/stagehand/pull/3139) [`e48dc5b`](https://github.com/browserbase/stagehand/commit/e48dc5b2d2f0a0a2ed23226cacc562243e2cc888) Thanks [@shrey150](https://github.com/shrey150)! - Add `--provider` and `--mode` flags to `browse cloud search`.

## 0.11.1

### Patch Changes

- [#3055](https://github.com/browserbase/stagehand/pull/3055) [`8308d8d`](https://github.com/browserbase/stagehand/commit/8308d8dc0b61d7e6f7da7de61fa8692109ca0443) Thanks [@akeimach](https://github.com/akeimach)! - `functions init` now scaffolds a Stagehand project. It installs `@browserbasehq/stagehand` instead of `playwright-core`, installs the zod version that Stagehand uses, and writes a Stagehand starter function.

- [#3055](https://github.com/browserbase/stagehand/pull/3055) [`8308d8d`](https://github.com/browserbase/stagehand/commit/8308d8dc0b61d7e6f7da7de61fa8692109ca0443) Thanks [@akeimach](https://github.com/akeimach)! - Fix Functions builds that failed because of how `functions publish` generated `package-lock.json` or how `functions init` set up pnpm:

  - `functions publish` now generates `package-lock.json` without registry URLs, so private npm registries work.
  - `functions publish` now resolves local `file:` dependencies by building `package-lock.json` from the uploaded files rather than just `package.json`.
  - `functions publish` now prints npm's error output when it can't generate `package-lock.json`.
  - `functions init` now writes a `pnpm-workspace.yaml` that allows the esbuild build script, required by pnpm 11+.

- [#2542](https://github.com/browserbase/stagehand/pull/2542) [`514970e`](https://github.com/browserbase/stagehand/commit/514970e13f2ffe7528407dd2e57e41a77b61e785) Thanks [@shrey150](https://github.com/shrey150)! - Fix local browser discovery (`--auto-connect`, `browse doctor`) trusting a stale cached debugging port after a different Chrome process later reuses that same port.

## 0.11.0

### Minor Changes

- [#3021](https://github.com/browserbase/stagehand/pull/3021) [`2c098f4`](https://github.com/browserbase/stagehand/commit/2c098f44857665045dbed31168ac36af920774d9) Thanks [@AzamAbdul](https://github.com/AzamAbdul)! - Add `browse functions secrets attach` to attach an existing project secret to a function by ID.

- [#3021](https://github.com/browserbase/stagehand/pull/3021) [`2c098f4`](https://github.com/browserbase/stagehand/commit/2c098f44857665045dbed31168ac36af920774d9) Thanks [@AzamAbdul](https://github.com/AzamAbdul)! - Add `browse cloud secrets create` with public-key lookup, local encryption, and secret input from stdin, a named environment variable, or a hidden prompt.

- [#3021](https://github.com/browserbase/stagehand/pull/3021) [`2c098f4`](https://github.com/browserbase/stagehand/commit/2c098f44857665045dbed31168ac36af920774d9) Thanks [@AzamAbdul](https://github.com/AzamAbdul)! - Add `browse functions secrets detach` to remove a function-secret attachment without deleting the project secret.

- [#3021](https://github.com/browserbase/stagehand/pull/3021) [`2c098f4`](https://github.com/browserbase/stagehand/commit/2c098f44857665045dbed31168ac36af920774d9) Thanks [@AzamAbdul](https://github.com/AzamAbdul)! - Add commands to retrieve project secret metadata and delete a project secret by ID.

- [#3021](https://github.com/browserbase/stagehand/pull/3021) [`2c098f4`](https://github.com/browserbase/stagehand/commit/2c098f44857665045dbed31168ac36af920774d9) Thanks [@AzamAbdul](https://github.com/AzamAbdul)! - Add `browse functions secrets list` to list attached secret metadata with cursor pagination and creation-time filters.

- [#3021](https://github.com/browserbase/stagehand/pull/3021) [`2c098f4`](https://github.com/browserbase/stagehand/commit/2c098f44857665045dbed31168ac36af920774d9) Thanks [@AzamAbdul](https://github.com/AzamAbdul)! - Add `browse cloud secrets list` to list project secret metadata with pagination and date filters.

- [#3021](https://github.com/browserbase/stagehand/pull/3021) [`2c098f4`](https://github.com/browserbase/stagehand/commit/2c098f44857665045dbed31168ac36af920774d9) Thanks [@AzamAbdul](https://github.com/AzamAbdul)! - Add `browse cloud secrets update` to replace a secret value by ID with local encryption and stdin, environment variable, or hidden prompt input.

### Patch Changes

- [#2799](https://github.com/browserbase/stagehand/pull/2799) [`21f4443`](https://github.com/browserbase/stagehand/commit/21f444358cef39dd0c2d928720d9311c11276cdb) Thanks [@shrey150](https://github.com/shrey150)! - Use catalog source paths when cloning templates and print setup commands that match the generated project's package manager and Python environment.

## 0.10.0

### Minor Changes

- [#2835](https://github.com/browserbase/stagehand/pull/2835) [`38e3a20`](https://github.com/browserbase/stagehand/commit/38e3a2045f1f92951e2e01b636f120eac90cdf81) Thanks [@shrey150](https://github.com/shrey150)! - migrate the Browse CLI runtime to Stagehand V4 and remove the `--return-xpath` option from coordinate actions

## 0.9.6

### Patch Changes

- [#2356](https://github.com/browserbase/stagehand/pull/2356) [`04c8ee4`](https://github.com/browserbase/stagehand/commit/04c8ee48ffb6c0b1eae2f201a6d756b679d46355) Thanks [@Kylejeong2](https://github.com/Kylejeong2)! - Replace raw daemon socket connection errors with a human-readable message that includes the exact `browse open` command needed to start the session.

- [#2361](https://github.com/browserbase/stagehand/pull/2361) [`2a6e20b`](https://github.com/browserbase/stagehand/commit/2a6e20b068bb724bdbd3c192b6463acd6b9b817c) Thanks [@shrey150](https://github.com/shrey150)! - Warn when auto-loading variables from `.env` and add `BROWSE_LOAD_DOTENV` to opt out ahead of a future release where this will be off by default.

## 0.9.5

### Patch Changes

- [#2335](https://github.com/browserbase/stagehand/pull/2335) [`19f9f5a`](https://github.com/browserbase/stagehand/commit/19f9f5a2631573b9952e4df7fbd2c8765c5fac5b) Thanks [@shrey150](https://github.com/shrey150)! - Add `browse skills show` to print the bundled skill and point agents to it from `--help`.

## 0.9.4

### Patch Changes

- [#2296](https://github.com/browserbase/stagehand/pull/2296) [`2f5e085`](https://github.com/browserbase/stagehand/commit/2f5e085a38aa6d8d52eb33017c64385a75e192cf) Thanks [@shrey150](https://github.com/shrey150)! - `browse snapshot` now prints the accessibility tree only by default, omitting the `xpathMap`/`urlMap` ref maps. Pass `--full` to include them. Ref-based element commands are unaffected.

## 0.9.3

### Patch Changes

- [#2310](https://github.com/browserbase/stagehand/pull/2310) [`77a8e92`](https://github.com/browserbase/stagehand/commit/77a8e926ac525264e41a3686808270efd3b4fd9f) Thanks [@shrey150](https://github.com/shrey150)! - browse is now also distributed as a Docker image: `ghcr.io/browserbase/browse` (multi-arch `linux/amd64,linux/arm64`, pinned to each release). Lets code sandboxes consume the CLI by image reference without a Dockerfile.

## 0.9.2

### Patch Changes

- [#2284](https://github.com/browserbase/stagehand/pull/2284) [`70b72d3`](https://github.com/browserbase/stagehand/commit/70b72d36907254fb3719ea5f520d37d362a11319) Thanks [@shrey150](https://github.com/shrey150)! - Add named contexts to the CLI so you can reuse a Browserbase context by a memorable name instead of its ID. `browse cloud contexts create --name <name>` saves a local name→ID alias (stored at `(XDG_CONFIG_HOME||~/.config)/browserbase/contexts.json`, honoring `BROWSERBASE_CONFIG_DIR`), `browse cloud contexts add <name> <id>` names a context you already have, `browse cloud contexts list` shows your saved names, and any place that accepts a context ID — `contexts get|update|delete` and `sessions create --context-id` — now also accepts a saved name. Deleting a context prunes its local alias, and a typo'd name fails with a "did you mean?" hint instead of a cryptic API error. The map is purely client-side: it stores the same IDs the API already returns, and a missing or corrupt file degrades to "no saved contexts" rather than erroring.

- [#2282](https://github.com/browserbase/stagehand/pull/2282) [`b8132f6`](https://github.com/browserbase/stagehand/commit/b8132f6a3350ba5682f6ead07d72f86d34286b16) Thanks [@shrey150](https://github.com/shrey150)! - Add `--verified` and `--proxies` to remote driver sessions so `browse open <url> --remote --verified --proxies` opens a Verified and/or proxied Browserbase session in one command — no more create-then-attach with `--cdp`.

  - The flags are valid only with `--remote` (they are never implied, since that would silently switch to billed cloud sessions) and are sticky for the session's lifetime like `--headed`/`--headless`: a re-open requesting different settings fails with the usual stop-and-reopen error.
  - Because the session is created through the normal remote path (not a raw `--cdp` attach), it keeps its Browserbase identity and the `browse_cli` attribution tag. `browse status` and `browse doctor` now surface the Browserbase session ID, the dashboard URL, the live-view (debug) URL, and the verified/proxies state.
  - `--verified` requires a Browserbase Scale plan.

- [#2280](https://github.com/browserbase/stagehand/pull/2280) [`39d7638`](https://github.com/browserbase/stagehand/commit/39d7638022b742f9d24776b6dc5d70a992aaeabf) Thanks [@shrey150](https://github.com/shrey150)! - Honor `BROWSERBASE_API_KEY` passed to an already-running driver daemon. Previously, if the first remote command started the daemon without a key, a later `BROWSERBASE_API_KEY=… browse open <url> --remote` (or an exported key in a new shell) kept failing with "Missing BROWSERBASE_API_KEY" because the detached daemon captured `process.env` once at spawn time and never saw the new key. The client now forwards the caller's key over the (localhost, owner-only) driver socket with every command, and the daemon threads it straight into the Stagehand constructor when it creates the session — so an inline or exported key works without a manual `browse stop` and restart. The forwarded key is never written back into the daemon's `process.env`; its only home is the live session. Already-initialized warm sessions are untouched; the forwarded key only takes effect at session init. The local-only (CDP-only) build forwards nothing and remains free of any API-key code path.

- [#2297](https://github.com/browserbase/stagehand/pull/2297) [`c18ab34`](https://github.com/browserbase/stagehand/commit/c18ab345e00451237ebd2bcf3567a76bbf1e52a3) Thanks [@shrey150](https://github.com/shrey150)! - Remove the `browse refs` command. It only re-printed the `xpathMap`/`urlMap` cached from the last `browse snapshot` — which `browse snapshot` already returns — so it was redundant, and it returned stale maps if the page had changed since that snapshot.

## 0.9.1

### Patch Changes

- [#2277](https://github.com/browserbase/stagehand/pull/2277) [`263e4d4`](https://github.com/browserbase/stagehand/commit/263e4d437dbdb722b9801488dd8cb40b8d78106e) Thanks [@shrey150](https://github.com/shrey150)! - Attribute CLI-driven Browserbase usage to an anonymous install. Remote browser sessions now stamp `install_id` and `cli_version` (alongside `browse_cli`) onto `userMetadata`, and cloud Search/Fetch requests send `x-bb-client` and `x-bb-install-id` headers. The install id reuses the existing anonymous telemetry marker; resolution is best-effort and never blocks or fails a command.

## 0.9.0

### Minor Changes

- [#2246](https://github.com/browserbase/stagehand/pull/2246) [`303ab2c`](https://github.com/browserbase/stagehand/commit/303ab2c03c68e239c5e27c6fe9f0fa02b12c4749) Thanks [@shrey150](https://github.com/shrey150)! - `browse screenshot` now writes a file by default instead of printing base64 to stdout. Bare invocations save to `screenshot-<yyyymmdd-hhmmss>.<type>` in the current directory (with a collision counter instead of overwriting) and print `{ "saved": "<path>" }`. A new `--base64` flag preserves the legacy behavior of printing `{ "base64": "..." }` to stdout; it is mutually exclusive with `--path`. `--path` behavior is unchanged.

  Note for scripts that parsed the bare-invocation base64 output: pass `--base64` to keep the old stdout contract.

### Patch Changes

- [#2250](https://github.com/browserbase/stagehand/pull/2250) [`8b83bb7`](https://github.com/browserbase/stagehand/commit/8b83bb7bb51c81b05014fac4a77bc653a90ca98b) Thanks [@shrey150](https://github.com/shrey150)! - Fix `browse skills add` on Windows and bound the unbounded installer stages.

  - Quote the `npx` command and arguments when spawning through cmd.exe (`shell: true` for `.cmd`/`.bat` shims), so the default `C:\Program Files\nodejs\npx.cmd` path and install paths with spaces (e.g. `C:\Users\First Last\...`) no longer split at the space and fail with "'C:\Program' is not recognized".
  - Kill the `npx skills add` child after a 180s deadline (SIGTERM, then SIGKILL) and fail with a clear message and a distinct `skill_install_timeout` telemetry result code instead of hanging forever.
  - Bound the catalog and skill-file fetches with a 10s abort timeout, preserving the existing catalog-unavailable fallback semantics when a fetch hangs.

## 0.8.5

### Patch Changes

- [#2258](https://github.com/browserbase/stagehand/pull/2258) [`2441cd4`](https://github.com/browserbase/stagehand/commit/2441cd4197da67896dca1e4a856673032fd66c74) Thanks [@shrey150](https://github.com/shrey150)! - Stop headed local sessions from stealing OS focus on every command.

  In headed managed-local mode the browse daemon re-resolved the active page on every subcommand and called `setActivePage()` unconditionally, which ends in a CDP `Target.activateTarget`. On macOS that raises the whole Chrome app to the OS foreground, stealing keyboard focus from the editor/terminal on each `browse navigate/snapshot/get/…` — making the CLI nearly unusable alongside a coding agent and impossible to parallelize. The active tab is now re-activated only when it actually changes; explicit `tab new` / `tab select` still foreground intentionally.

- [#2249](https://github.com/browserbase/stagehand/pull/2249) [`4ee8d99`](https://github.com/browserbase/stagehand/commit/4ee8d9948c143e114b33b8b63b90c75daec1545d) Thanks [@shrey150](https://github.com/shrey150)! - Add did-you-mean suggestions and telemetry for unknown commands.

  - Unknown commands (e.g. `browse sessions`, `browse search`, `browse auth status` — old Commander-era syntax — plus plain typos like `browse opne`) now print an actionable suggestion on stderr: an explicit alias table maps old syntax to the current command tree, with a Levenshtein nearest-match fallback for typos. The clause is omitted when there is no decent match.
  - A new `cli.command_not_found` telemetry event makes this failure class measurable. Privacy: only the sanitized attempted command id and the computed suggestion are sent — never raw argv, which can contain URLs, selectors, or secrets.
  - oclif's standard "command not found" error and exit code 2 are preserved; no new runtime dependency (deliberately avoids `@oclif/plugin-not-found`, which prompts interactively and is agent-hostile).

- [#2248](https://github.com/browserbase/stagehand/pull/2248) [`cffcc91`](https://github.com/browserbase/stagehand/commit/cffcc91add8edc1f9b9f0846b36ecb8ea51605d0) Thanks [@shrey150](https://github.com/shrey150)! - Make driver (browser session) failures actionable, classified, and self-correcting.

  - An invalid `BROWSERBASE_API_KEY` no longer surfaces a bare `401 Unauthorized`: remote init failures are classified (401 invalid key, 403 permissions/plan, other) into actionable messages that point at the key settings page, `--local`, and `browse doctor`.
  - A missing local Chrome now explains how to install Chrome, attach with `--cdp`, or switch to remote, instead of leaking chrome-launcher internals.
  - Cached init failures back off exponentially (5s doubling, capped at 5 minutes) and append a "failing repeatedly" hint after 3 consecutive failures, so retry-looping agents get a clear self-correction signal instead of instant identical errors forever.
  - The daemon protocol now carries optional `code`/`httpStatus` on error responses (backward compatible), and the client records them as telemetry result codes — `open` failures stop being 94% `unexpected`. New codes include `remote_auth_401`, `remote_auth_403`, `remote_session_create_failed`, `no_chrome_found`, `stale_ref`, `no_active_page`, `daemon_lock_timeout`, `daemon_unresponsive`, `daemon_socket_timeout`, and `daemon_spawn_failed`.

- [#2201](https://github.com/browserbase/stagehand/pull/2201) [`9971a7b`](https://github.com/browserbase/stagehand/commit/9971a7b3d8ecca255b4548cfb9128657c053cca7) Thanks [@shrey150](https://github.com/shrey150)! - Add Chrome launch arg flags for managed local browser sessions: `--chrome-arg <flag>` (repeatable) appends launch args on top of Chrome's defaults, `--ignore-default-chrome-arg <flag>` (repeatable) drops specific default args, and `--no-default-chrome-args` launches without any of Chrome's defaults.

- [#2251](https://github.com/browserbase/stagehand/pull/2251) [`3ecf09e`](https://github.com/browserbase/stagehand/commit/3ecf09eabb7f3cd107bf64378664416597e912c8) Thanks [@shrey150](https://github.com/shrey150)! - Emit a `skill_id` property on `cli.command_completed` telemetry.

  The validated, catalog-public skill id (e.g. `yelp.com/extract-reviews`, or `bundled/browse` for `skills install`) is attached to the completion event for `browse skills add`/`install`, covering both successful installs and every downstream failure path (`skill_not_found`, `skill_install_failed`, ...). Only the parsed, regex-validated id is ever attached — never the raw argument.

## 0.8.4

### Patch Changes

- [#2213](https://github.com/browserbase/stagehand/pull/2213) [`7449046`](https://github.com/browserbase/stagehand/commit/7449046647c30800404c333dd604bacccba0aa7c) Thanks [@shrey150](https://github.com/shrey150)! - fix(cli): request the full template catalog via scope=all so `browse templates list` returns all templates, not just playground-runnable ones

- [#2210](https://github.com/browserbase/stagehand/pull/2210) [`a9552fd`](https://github.com/browserbase/stagehand/commit/a9552fde629a2b13bc32dedc002e401af90b866c) Thanks [@shrey150](https://github.com/shrey150)! - Make `browse skills add` failures diagnosable and fail cleanly on unknown skills.

  - Unknown (non-generated) skill ids now fail fast with an actionable "not found in the catalog" message pointing at `browse skills find`/`browse skills list`, instead of silently git-cloning the entire browse.sh repo and exiting with an opaque error.
  - The `npx skills add` child's output is now buffered (tail) while still streaming live to the terminal, so a nonzero exit surfaces the real reason instead of a bare exit code.
  - Failures now record distinct telemetry result codes (`skill_not_found`, `invalid_skill_id`, `npx_missing`, `skill_install_failed`) so the failure modes are measurable.
  - `browse skills add` with no argument now prints actionable guidance (the `<domain>/<task>` form plus `browse skills find`) instead of oclif's bare "Missing 1 required arg".

## 0.8.3

### Patch Changes

- [#2192](https://github.com/browserbase/stagehand/pull/2192) [`e7d3b55`](https://github.com/browserbase/stagehand/commit/e7d3b55f69f2a1fd75e92dea8f831f96fa6180d3) Thanks [@shrey150](https://github.com/shrey150)! - Lead-with-local onboarding: the missing-API-key error on cloud commands now tells users that local browser automation needs no key and points them to `browse open <url> --local`. The remote-mode driver error is clearer about when a key is required versus when local mode works without one.

## 0.8.2

### Patch Changes

- e29aeac: Update README demo GIF link

## 0.8.1

### Patch Changes

- 67d0ce8: Restore CLI telemetry agent attribution.
- c9a4236: Restore CLI completion telemetry result and HTTP metadata.

## 0.8.0

### Minor Changes

- 013f345: Add Browserbase Fetch API output formats to `browse cloud fetch`, defaulting to markdown with support for raw and schema-based JSON output.

## 0.7.3

### Patch Changes

- 87c0535: Publish the updated npm README.

## 0.7.2

### Patch Changes

- c0ed7ff: Allow `browse skills list` and `browse skills find` to display any skill method value returned by the Browse.sh catalog.

## 0.7.1

### Patch Changes

- 4d4f7f4: Make skills and templates list-style output human-readable in terminals while preserving JSON output for scripts.

## 0.7.0

### Minor Changes

- 147540b: Add `browse skills list` and `browse skills find` for Browse.sh catalog discovery.

### Patch Changes

- f156c32: Add human-readable table output for cloud session, project, and search lists while preserving JSON for scripts.

## 0.6.1

### Patch Changes

- cc5f649: Make browse driver sessions recover when no active page is selected and reuse matching daemon targets for broad local or remote mode flags.

## 0.6.0

### Minor Changes

- b3425a3: Add Browserbase cloud API commands under the new `browse cloud` oclif taxonomy.
- b3425a3: Port the browse driver command surface onto native oclif commands.
- b3425a3: Add the initial native browse driver daemon foundation with top-level open, status, and stop commands.
- b3425a3: Add native `browse functions` commands for initializing, developing, publishing, and invoking Browserbase Functions.
- b3425a3: Add `browse skills add` for site-specific skill installation.
- b3425a3: Add `browse skills install` for installing the bundled Browse CLI skill.
- b3425a3: Add Browserbase template listing, search, and clone commands.
- b3425a3: Add best-effort PostHog telemetry for oclif command lifecycle events.
- b3425a3: Introduce the minimal oclif-based `browse` CLI scaffold.
- b3425a3: Add a lightweight npm registry update notice for the browse CLI.

### Patch Changes

- b3425a3: Add alpha release automation for publishing browse canaries from the oclif and main trunks.
- b3425a3: Add a read-only `browse doctor` command for browser driver session diagnostics.
- b3425a3: Create a fresh browser page when `browse open` finds an initialized session with no pages.
- b3425a3: Generate and package the oclif manifest to reduce browse CLI startup latency.
- b3425a3: Harden local Functions dev CORS and owner-only driver runtime artifacts.
- b3425a3: Use --verified for Browserbase Verified sessions while accepting --advanced-stealth as a hidden compatibility alias.

## 0.5.7

### Patch Changes

- e0c7b2b: Improve CLI telemetry classification for browse wrapper failures and generic API HTTP errors.

## 0.5.6

### Patch Changes

- 038517f: Capture structured telemetry result codes and HTTP status details for CLI fetch and search failures.

## 0.5.5

### Patch Changes

- 644d4ce: Tag telemetry events with the detected agent harness (Claude Code, Codex, Cursor, etc.) so we can understand how the CLI is invoked across environments.

## 0.5.4

### Patch Changes

- 4b9e2aa: Add a Browserbase settings hint to missing API key errors so users know where to find their API key.
- 35cc5b0: Clarify browse and skills installation flows with explicit `--install` flags while keeping `--yes` as a compatibility alias.
- 440f753: Add CLI auto-update checks with npm registry lookup, a shared global `--yes` prompt context, and update/install prompt handling improvements for `browse` and `skills`.

## 0.5.3

### Patch Changes

- 5012468: Add privacy-safe lifecycle telemetry for command invocation and completion events.

## 0.5.2

### Patch Changes

- 22df06e: Fix `bb templates clone` to scaffold full `create-browser-app` boilerplate instead of cloning only the raw template files.

## 0.5.1

### Patch Changes

- 2f0ac7a: Add `bb templates` command for listing and cloning starter templates

## 0.5.0

### Minor Changes

- e63ad9f: Add first-class flags to `bb sessions create` for commonly used session parameters (--proxies, --advanced-stealth, --solve-captchas, --region, --keep-alive, --timeout, --block-ads, --context-id, --persist, --record-session, --log-session, --viewport, --extension-id). Flags merge with --body JSON when both are provided, with flags taking precedence.

## 0.4.0

### Minor Changes

- 69a88fe: Make CLI more agent-friendly: add `--yes`/`-y` flag to `browse` and `skills` to skip interactive prompts, add usage examples to `--help` for every subcommand, add `--stdin` flag for piped JSON input on `sessions create/update` and `contexts create`, and fix readline hanging in non-interactive environments.

## 0.3.2

### Patch Changes

- e8822fe: Improve README with comprehensive command reference, usage examples, and configuration docs

## 0.3.1

### Patch Changes

- 82ec911: Add ASCII art banner and hidden `bb b` easter egg command

## 0.3.0

### Minor Changes

- 497145b: Add `bb search` command for the Browserbase Search API

## 0.2.1

### Patch Changes

- 1728c46: Read CLI version from package.json instead of hardcoding it, so `bb -V` stays in sync with changesets

## 0.2.0

### Minor Changes

- 09f4bf6: Add `bb skills` command to install Browserbase agent skills via `npx skills add browserbase/skills`.

### Patch Changes

- cd489c9: Improve CLI subcommand descriptions for clarity.
- 5953230: Add release automation for publishing `@browserbasehq/cli` to npm.
