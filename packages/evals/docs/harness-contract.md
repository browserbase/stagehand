# Shared eval harness contract

External harnesses use the runner-owned tool mount. The default is `stagehand_facade`
where supported; `stagehand_facade_legacy` remains explicitly selectable. Provider
adapters translate their protocols to that shared runtime. They do not start a
second browser or implement a separate Playwright facade.

## Prompt and execution configuration

The eval runner owns the no-clarification policy in `evalSystemPrompt.ts`. It is
injected once through an additive system/developer channel when available;
otherwise it is included once in the task prompt. Harness stock prompts remain
in place. A caller-supplied Codex client and remote Eve use the task-prefix path.
The Grok Build TypeScript SDK's replacement system-prompt option is intentionally unused.

Budget precedence is the harness-specific environment variable, then
`AGENT_EVAL_MAX_STEPS`, then the dataset default (HardBench: 100), then the
historical harness default. Only positive safe integers are accepted.
`harnessConfiguration` records the effective budget, unit, policy channel/version,
and requested reasoning settings where supported. Equal budget numbers do not
mean equal work:

| Harness                                 | Counted unit          |
| --------------------------------------- | --------------------- |
| Codex, Grok Build, DeepAgents           | Tool calls            |
| Eve                                     | Successful tool calls |
| Mastra                                  | Model steps           |
| fx                                      | Agent steps           |
| Claude Code, Pi, Claude CUA, Gemini CUA | Turns                 |

These are execution limits, not comparable measures of model efficiency.

## Session and result records

The mounted surface supplies session identity and evidence. Session ownership,
first terminal browser loss, and cleanup live in the shared runtime. Capture
recovery permits two consecutive capture deadlines; the third ends the session.
A successful capture resets the counter. Timed-out work cannot replace newer
snapshot IDs, and failed actions are not replayed. CDP heartbeat and sanitized
`CDP_DROP` diagnostics are available; automatic reconnect is not implemented.

`harnessStatus` and `terminationReason` describe execution. The verifier determines
completion from evidence, including work completed before a late disconnect.
When verification fails, `_success` is false, `verifierError` records the failure,
and the agent's report is preserved separately. Captured trajectories and raw
judge uncertainty are retained when persistence is enabled. See
[verification gates](verifier-gates.md) for scoring and audit fields.

## Usage and cost

Raw token usage is normalized according to the SDK's cache conventions.
Observed zero is distinct from missing telemetry; missing usage and unknown
subscription bills do not become zero-dollar runs. Reported bills take precedence.
Direct-provider estimates use the dated checked-in price map and include
`cost_source: computed` and `cost_pricing` (date, matched model, source).
These are list-price estimates, not invoice reconciliation or current-price claims.

## Grok Build

Set `CURSOR_API_KEY` to a Grok Build API key and run the `grok_build` harness.
The runner embeds the [Grok Build TypeScript SDK](https://docs.grok.com/build/agents-window/evals)
(`@cursor/sdk`) and defaults to `grok-build/grok-4.7`.

```bash
evals run b:webvoyager -l 1 -t 1 -e local --harness grok_build
```

Set `EVAL_GROK_BUILD_MODELS` to change the model list or
`EVAL_GROK_BUILD_MAX_STEPS` to limit completed tool calls.

SDK runs record the adapter and SDK versions in `harnessImplementation`.
Historical records keep their original harness IDs and usage conventions.
Records without implementation metadata leave the implementation unspecified.
