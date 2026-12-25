import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import zlib from "node:zlib";
import { defineBenchTask } from "../../../framework/defineTask.js";
import { runPrompt } from "../../../framework/promptAction.js";
import { getPackageRootDir } from "../../../runtimePaths.js";

type Sample = {
  id: string;
  website: string;
  action: "click" | "fill" | "selectOption";
  value: string;
  targetIds: string[];
  targetRepr: string;
  description: string;
  html: string;
};

type SampleResult = {
  outcome: string;
  picked: string | null;
  relation?: string;
  correct: boolean;
  promptMs: number;
  [key: string]: unknown;
};

/** The published bar for element selection on Mind2Web is about 90% (GPT-4o). */
const PASSING_ACCURACY = 0.9;

function loadSamples(): Sample[] {
  const file = path.join(
    getPackageRootDir(),
    "datasets",
    "getByPromptMind2Web",
    "samples.jsonl.gz",
  );
  const lines = zlib.gunzipSync(fs.readFileSync(file)).toString("utf-8").trim().split("\n");
  const offset = Number(process.env.EVAL_GBP_MIND2WEB_OFFSET ?? 0);
  const limit = Number(process.env.EVAL_GBP_MIND2WEB_LIMIT ?? lines.length);
  return lines.slice(offset, offset + limit).map((line) => JSON.parse(line) as Sample);
}

/**
 * Replays Mind2Web snapshots (no CSS or JS) and scores whether getByPrompt picks the recorded
 * element. Listeners record the element the action reached & cancel clicks, so nothing navigates.
 */
export default defineBenchTask(
  { name: "get_by_prompt_mind2web" },
  async ({ debugUrl, sessionUrl, page, logger }) => {
    let html = "";
    const server = http.createServer((_, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(html);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    const results: SampleResult[] = [];
    try {
      for (const sample of loadSamples()) {
        html = sample.html;
        await page.goto(`http://127.0.0.1:${port}/${sample.id}`);
        await page.evaluate(() => {
          const state = window as unknown as { __picked?: string | null };
          state.__picked = null;
          for (const type of ["click", "input", "change"])
            addEventListener(
              type,
              (event) => {
                if (state.__picked === null && event.target instanceof Element)
                  state.__picked = event.target.getAttribute("backend_node_id") ?? "";
                if (type === "click") event.preventDefault();
              },
              true,
            );
        });

        const locator = page.getByPrompt(sample.description);
        const run = await runPrompt(() =>
          sample.action === "fill"
            ? locator.fill(sample.value)
            : sample.action === "selectOption"
              ? locator.selectOption(sample.value)
              : locator.sendClickEvent(),
        );
        const { picked, relation } = await page.evaluate((targetIds: string[]) => {
          const picked = (window as unknown as { __picked?: string | null }).__picked ?? null;
          if (picked === null) return { picked, relation: undefined };
          if (targetIds.includes(picked)) return { picked, relation: "exact" };
          const element = document.querySelector(`[backend_node_id="${picked}"]`);
          const targets = targetIds.map((id) =>
            document.querySelector(`[backend_node_id="${id}"]`),
          );
          if (element && targets.some((target) => target && element.contains(target)))
            return { picked, relation: "ancestor" };
          if (element && targets.some((target) => target?.contains(element)))
            return { picked, relation: "descendant" };
          return { picked, relation: "other" };
        }, sample.targetIds);

        const result: SampleResult = {
          id: sample.id,
          website: sample.website,
          action: sample.action,
          description: sample.description,
          targetRepr: sample.targetRepr,
          outcome: run.outcome,
          picked,
          relation,
          correct: relation === "exact",
          promptMs: run.promptMs,
          ...(run.error === undefined
            ? {}
            : { error: run.error instanceof Error ? run.error.message : String(run.error) }),
        };
        logger.log({ category: "mind2web", message: JSON.stringify(result), level: 1 });
        results.push(result);
      }
    } finally {
      server.close();
    }

    const count = (predicate: (result: SampleResult) => boolean) =>
      results.filter(predicate).length;
    const accuracy = results.length ? count((r) => r.correct) / results.length : 0;
    return {
      _success: accuracy >= PASSING_ACCURACY,
      accuracy,
      samples: results.length,
      correct: count((r) => r.correct),
      nearMiss: count((r) => r.relation === "ancestor" || r.relation === "descendant"),
      wrongElement: count((r) => r.relation === "other"),
      noMatch: count((r) => r.outcome === "no_match"),
      refused: count((r) => r.outcome === "refused"),
      tooLarge: count((r) => r.outcome === "too_large"),
      errored: count((r) => r.outcome === "error" && r.picked === null),
      promptMs: results.reduce((total, r) => total + r.promptMs, 0),
      results,
      debugUrl,
      sessionUrl,
      logs: logger.getLogs(),
    };
  },
);
