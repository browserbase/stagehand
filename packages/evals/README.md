# Stagehand Evals

Agent benchmarks for Stagehand — `act`, `extract`, `observe`, `agent`, plus dataset-backed suites (WebVoyager, OnlineMind2Web, WebTailBench, Odysseys, HardBench).

Driven by an interactive TUI (`evals`) or single-shot CLI (`evals run …`). Tasks are auto-discovered from `tasks/bench/<category>/` — no registration step.

## Quickstart

From the stagehand repo root:

```bash
pnpm install
pnpm build:cli   # also: pnpm build, if you haven't built the workspace yet
```

This links an `evals` binary on your `PATH`. Launch the REPL:

```bash
evals
```

![REPL with help output](./assets/readme/help.png)

Or run a single target:

```bash
evals run extract -t 3 -c 5
evals run b:webvoyager -l 10
```

A `.env` in `packages/evals/` is loaded automatically. Provide whichever provider keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY`, …) and `BROWSERBASE_API_KEY` / `BROWSERBASE_PROJECT_ID` you need.

The rubric judge defaults to `google/gemini-3.5-flash`; set `EVAL_VERIFIER_MODEL` (or `evals config verifier set model …`) to change it. An `openrouter/<vendor>/<model>` id, for example `openrouter/google/gemini-3.5-flash`, sends the judge through OpenRouter with `OPENROUTER_API_KEY`, so a run needs no key from the judge's own vendor.

## TUI commands

Inside the REPL (or as `evals <command>` from your shell):

| Command                        | What it does                                                             |
| ------------------------------ | ------------------------------------------------------------------------ |
| `run [target] [options]`       | Run evals. Target can be a tier, category, task, or benchmark shorthand. |
| `list [tier] [--detailed]`     | List discovered tasks and categories.                                    |
| `new <tier> <category> <name>` | Scaffold a new task file.                                                |
| `config [set\|reset\|path]`    | Read or write defaults (env, trials, concurrency, model, …).             |
| `experiments`                  | Inspect and compare Braintrust experiment runs.                          |
| `help`                         | Show command help. Append `--help` to any command for details.           |

Use `Esc` to abort an in-flight run without exiting the REPL.

### Onboarding

`evals welcome` runs a guided first-run flow built on the agent benchmarks: an animated intro (the Stagehand mark, what evals measures, EVALS), then a deterministic replay of a real WebVoyager task — three models in lanes, named generically (Opus, Grok, Sol — the fastest and cheapest fails on a wrong condition filter; timings and costs are illustrative), a podium by accuracy · speed · cost, and a chat-style look inside the winning run. It ends on a real `run b:webvoyager -l 3 --harness claude_code -e local` (`--harness codex` when the key is OpenAI's; `-e browserbase` when that's the available browser) when an Anthropic or OpenAI key and a browser exist, or hands off to `evals setup`, a guided flow that asks only for what's missing (Anthropic/OpenAI key, browser), writes `packages/evals/.env`, and offers the first real run.

Set `EVALS_WELCOME_WIZARD=1` to auto-run the flow on the first REPL launch; `EVALS_NO_WELCOME=1` suppresses the first-run welcome. Any key advances the intro, Esc skips ahead, Ctrl+C cancels.

## Run targets

`evals run` accepts any of these shapes:

| Target                                                    | Meaning                        |
| --------------------------------------------------------- | ------------------------------ |
| _(none)_ / `all`                                          | All bench tasks                |
| `bench`                                                   | Entire bench tier              |
| `act` / `extract` / `observe` / `get_by_prompt` / `agent` | A category                     |
| `extract/extract_text`                                    | A specific task                |
| `b:webvoyager` / `b:onlineMind2Web` / `b:webtailbench`    | Dataset-backed benchmark suite |

`evals list` shows everything that's been discovered:

![evals list output](./assets/readme/list.png)

## Common options

| Flag                                                              | Purpose                                                                                 |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| `-e, --env <local\|browserbase>`                                  | Where the browser runs                                                                  |
| `-t, --trials <n>`                                                | Trials per task                                                                         |
| `-c, --concurrency <n>`                                           | Max parallel sessions                                                                   |
| `-m, --model <id>`                                                | Override the model matrix                                                               |
| `--api`                                                           | Run via the Stagehand API instead of the SDK                                            |
| `--harness <name>`                                                | Which agent harness drives the bench task (`evals run --help` lists them)               |
| `--tool <surface>`                                                | Tool surface the harness mounts; `stagehand_facade` is the Playwright-batch MCP surface |
| `-l, --limit <n>` / `-s, --sample <n>` / `-f, --filter key=value` | Suite shaping for benchmark targets                                                     |
| `--preview`                                                       | Print the resolved plan and exit — no browser, no LLM calls                             |
| `-v, --verbose` / `--follow <id>`                                 | Stream every case's log lines (or one case's) above the live board                      |
| `--json`                                                          | Print the end-of-run summary as JSON on stdout; the board and logs go to stderr         |

Concurrency is capped per model provider under the global `-c` value (default 3 per provider); tune with `EVAL_PROVIDER_CONCURRENCY=openai=6,anthropic=4` or `evals config providers set openai concurrency 6`. The cap applies within one `evals run`: separately launched runs don't share it. When the agent's own provider call hits a 429 or connect timeout, that provider's width is halved for 60 s and the row is retried once; a Browserbase session-create 429 is retried once after 20 s. Retried rows carry `provider_throttled` in Braintrust. A rate-limited judge never re-runs the agent.

Team defaults live in the tracked `evals.config.json` (schema v2: `defaults`, `benchmarks`, `harnesses`, `providers`, `verifier`, `campaign`). `evals config set …` writes your personal overrides to the gitignored `evals.config.local.json` beside it; add `--shared` to change the team file. Flags always win. Most `defaults` then come from the local file, the tracked file and the `EVAL_*` env vars in that order; `EVAL_SUCCESS_MODE` and `STAGEHAND_BROWSER_TARGET` are the exceptions and beat the config, as does the env twin of every other section. `.env` loads from the cwd first (it wins), then `packages/evals/.env` (where `evals setup` saves keys), and shell exports always win — `evals doctor` reports which file supplied each provider key.

`--preview` is useful for sanity-checking the plan before paying for a run:

![evals run --preview output](./assets/readme/preview.png)

A live run draws one row per case in flight: case id and site, the task, the phase it's in (`session` → `agent` → `verify`) and how long it has been running. Elapsed time turns yellow once a row outlasts three quarters of the finished ones. Rows waiting for a provider slot are counted in the queue line rather than shown; the `↓` marks a provider whose width was halved after a 429. The last few finishes show their outcome, and failures their session URL:

![Live bench run](./assets/readme/run-live.png)

Every case that logs anything gets its own file under `.trajectories/<run>/logs/` (with the provider in the name), whether or not you're watching. `-v` streams those lines above the board, attributed by case id; `--follow <id>` streams one case. While a run is going, `v` cycles the stream off → all → one (the oldest running case) → off, `?` shows the keys, and `esc` stops the run:

![Live bench run with -v](./assets/readme/run-verbose.png)

The end-of-run summary has one line per cell (harness × tool × model) with the pass rate, the failure kinds that aren't the agent's fault or aren't what they look like (`max_turns`, `sdk_error`, `gated`: the judge passed it, a deterministic check such as "never used the browser" failed it, and `ungraded`), and `retried`: rows retried after a provider 429, which may still have passed. Infra failures are listed with their reason and session URL; rubric fails by case id. `--json` emits the same as an object:

![Run summary](./assets/readme/run-summary.png)

When the judge grades nothing (a retired model, a bad key), every row fails closed, so the pass rate says nothing about the agent. The run says so and exits 1:

![Dead-judge banner](./assets/readme/run-dead-judge.png)

`evals doctor --harness a,b [--probe]` probes each harness (binary, key, key validity, extras like heap or `CODEX_HOME`), the judge and Browserbase, and prints the fix command for each failure that has one:

![evals doctor](./assets/readme/doctor.png)

## Shared harness behavior

See [the harness contract](docs/harness-contract.md) for tool surfaces, prompt policy,
budget units, session diagnostics, verification, and usage accounting.
See [HardBench](datasets/hardbenchmark/README.md) for corpus selection and rubric v1.2.

## Adding a bench task

```bash
evals new bench extract my_new_task
```

This drops a `defineBenchTask`-based file into `tasks/bench/extract/`. It will show up in `evals list` on next launch — no config edit needed.

```ts
// tasks/bench/extract/my_new_task.ts
import { defineBenchTask } from "../../../framework/defineTask.js";

export default defineBenchTask({
  name: "my_new_task",
  tags: ["regression"],
  run: async ({ stagehand, logger }) => {
    // ... drive stagehand, return { _success: boolean, ... }
  },
});
```

## `get_by_prompt` tasks

Tasks in `tasks/bench/get_by_prompt/` run one prompt locator action and check the page. They run
against decision models, not the language models the other categories use:

```bash
EVAL_DECISION_MODELS=openai/gpt-6-luna evals run get_by_prompt
```

`EVAL_DECISION_MODELS` is a comma-separated list and defaults to `openai/gpt-6-luna`. In a mixed
run such as `regression`, each `get_by_prompt` task runs once per decision model, and the other
tasks run against `EVAL_MODELS` as usual.

Wrap each action in `runPrompt` from `framework/promptAction.ts`. It times the action and names how
it ended (`acted`, `no_match`, `refused`, `too_large` or `error`). The run summary carries
`outcome` and `promptMs` for each task, and `matchProbability` when the model reported no match
with one. Name tasks `get_by_prompt_<name>`:
task names are shared across categories.

The tasks on large pages (hundreds of rows, a page too big for one request, several scroll panels)
also carry the `get_by_prompt_stress` tag, so they can be run on their own:

```bash
evals run get_by_prompt_stress
```

A task that does not pass yet stays out of `regression` and keeps checking for the real result.

## Tracing / Observability

Runs stream into Braintrust when `BRAINTRUST_API_KEY` is set; otherwise a local summary prints to stdout. Use `evals experiments` to inspect and diff past Braintrust runs.

### Recording observation tasks

Use the [observation task recorder](tasks/README.md) to capture a rendered
page for a static `extract()` or `observe()` regression. It provides a standalone
HTML artifact and provenance metadata; dynamic application replay is outside its
scope.
