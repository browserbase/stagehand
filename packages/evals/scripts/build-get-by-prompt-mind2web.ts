/**
 * Builds datasets/getByPromptMind2Web/samples.jsonl.gz: single-step Mind2Web (test_website)
 * snapshots, each with one LLM-written element description for page.getByPrompt().
 *
 *   tsx scripts/build-get-by-prompt-mind2web.ts --cache <empty dir for downloads>
 *
 * Needs ANTHROPIC_API_KEY. Mind2Web is CC BY 4.0 (osunlp/Multimodal-Mind2Web).
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import dotenv from "dotenv";

const PACKAGE_ROOT = path.resolve(import.meta.dirname, "..");
dotenv.config({ path: path.join(PACKAGE_ROOT, ".env"), quiet: true });

const ROWS_URL =
  "https://datasets-server.huggingface.co/rows?dataset=osunlp/Multimodal-Mind2Web&config=default&split=test_website";
const TOTAL_ROWS = 1019;
const PAGE_SIZE = 100;
const PER_WEBSITE = 20;
const MAX_HTML_CHARS = 400_000;
const DESCRIBER_MODEL = "claude-sonnet-5-5";
const OUT_PATH = path.join(PACKAGE_ROOT, "datasets", "getByPromptMind2Web", "samples.jsonl.gz");

type Row = {
  action_uid: string;
  raw_html: string;
  operation: string;
  pos_candidates: string[];
  website: string;
  confirmed_task: string;
  action_reprs: string[];
  target_action_index: string;
  target_action_reprs: string;
};

type Mind2WebSample = {
  id: string;
  website: string;
  action: "click" | "fill" | "selectOption";
  value: string;
  targetIds: string[];
  targetRepr: string;
  description: string;
  html: string;
};

const cacheArg = process.argv.indexOf("--cache");
if (cacheArg === -1 || !process.argv[cacheArg + 1]) throw new Error("Pass --cache <dir>");
const cacheDir = path.resolve(process.argv[cacheArg + 1]);
fs.mkdirSync(cacheDir, { recursive: true });

async function loadRows(): Promise<Row[]> {
  const rows: Row[] = [];
  for (let offset = 0; offset < TOTAL_ROWS; offset += PAGE_SIZE) {
    const file = path.join(cacheDir, `page_${offset}.json`);
    if (!fs.existsSync(file)) {
      const response = await fetch(`${ROWS_URL}&offset=${offset}&length=${PAGE_SIZE}`);
      fs.writeFileSync(file, await response.text());
    }
    const page = JSON.parse(fs.readFileSync(file, "utf-8")) as { rows?: { row: Row }[] };
    // The rows API refuses some pages (parquet scan limit); those rows are skipped.
    if (!page.rows) console.warn(`skipping rows ${offset}-${offset + PAGE_SIZE - 1}`);
    rows.push(...(page.rows ?? []).map(({ row }) => row));
  }
  return rows;
}

/** Restores the attribute names Mind2Web rewrote, so Chrome sees labels, values & links. */
function normalizeHtml(html: string): string {
  return (
    "<!DOCTYPE html>\n" +
    html
      .replace(/<text backend_node_id="\d+">([^<]*)<\/text>/g, "$1")
      .replace(/ aria_label="/g, ' aria-label="')
      .replace(/ aria_description="/g, ' aria-description="')
      .replace(/ input_value="/g, ' value="')
      .replace(/ input_checked="true"/g, " checked")
      .replace(/ option_selected="true"/g, " selected")
      .replace(/<a backend_node_id=/g, '<a href="#" backend_node_id=')
  );
}

function elementSource(html: string, id: string): string {
  const start = html.lastIndexOf("<", html.indexOf(` backend_node_id="${id}"`));
  return html.slice(start, start + 1200);
}

function stripIds(html: string): string {
  return html.replace(/ backend_node_id="\d+"/g, "").replace(/\n\s+/g, "\n");
}

function selectAction(row: Row, html: string, id: string): Mind2WebSample["action"] | undefined {
  const { op, value } = JSON.parse(row.operation) as { op: string; value: string };
  if (op === "CLICK") return "click";
  if (op === "TYPE") return "fill";
  if (op !== "SELECT") return undefined;
  const select = new RegExp(`<select backend_node_id="${id}"[\\s\\S]*?</select>`).exec(html);
  // Only real <select>s whose option text matches the recorded value.
  return select && select[0].includes(`>${value}<`) ? "selectOption" : undefined;
}

async function describe(row: Row, html: string, id: string): Promise<string> {
  const at = html.indexOf(` backend_node_id="${id}"`);
  const context = stripIds(html.slice(Math.max(0, at - 4000), at + 1500));
  const target = stripIds(elementSource(html, id));
  const prompt = `You write element descriptions for a browser automation API: page.getByPrompt("<description>") finds one element on the page from a short natural-language description.

Write the description a developer would pass to find the TARGET element below. Rules:
- Name it by its visible text, label, placeholder or aria-label, and its role (button, link, field, dropdown, option, checkbox...).
- Add the section or nearby heading only when needed to tell it apart from similar elements.
- Do not describe the user's overall goal, do not mention HTML attributes, tag names in angle brackets, or ids.
- At most 15 words, lowercase start, like "the Sort by dropdown" or "the Andorra option in the country list".
Reply with the description only.

Website: ${row.website}
User's overall task (context only): ${row.confirmed_task}
Recorded action: ${row.target_action_reprs}

TARGET element (start of its HTML):
${target}

Surrounding HTML (target is inside):
${context}`;

  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY ?? "",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: DESCRIBER_MODEL,
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!response.ok) throw new Error(`describe failed: ${response.status} ${await response.text()}`);
  const body = (await response.json()) as { content: { type: string; text?: string }[] };
  const text = body.content.find((block) => block.type === "text")?.text;
  if (!text) throw new Error(`describe returned no text: ${JSON.stringify(body)}`);
  return text.trim().replace(/^"([^"]*)"$/, "$1");
}

const rows = await loadRows();
const byWebsite = new Map<string, { row: Row; id: string; action: Mind2WebSample["action"] }[]>();
for (const row of rows) {
  if (!row.pos_candidates.length || row.raw_html.length > MAX_HTML_CHARS) continue;
  const ids = row.pos_candidates.map(
    (c) => (JSON.parse(c) as { backend_node_id: string }).backend_node_id,
  );
  const id = ids[0];
  if (!row.raw_html.includes(` backend_node_id="${id}"`)) continue;
  const action = selectAction(row, row.raw_html, id);
  if (!action) continue;
  const list = byWebsite.get(row.website) ?? [];
  list.push({ row, id, action });
  byWebsite.set(row.website, list);
}

const picked = [...byWebsite.values()].flatMap((list) => {
  // Evenly spaced, so a website's sample spans its tasks rather than its first few.
  const step = Math.max(1, list.length / PER_WEBSITE);
  return Array.from(
    { length: Math.min(PER_WEBSITE, list.length) },
    (_, i) => list[Math.floor(i * step)],
  );
});

const samples: Mind2WebSample[] = [];
for (let i = 0; i < picked.length; i += 10) {
  const batch = picked.slice(i, i + 10);
  const descriptions = await Promise.all(
    batch.map(({ row, id }) => describe(row, row.raw_html, id)),
  );
  batch.forEach(({ row, action }, j) => {
    samples.push({
      id: row.action_uid,
      website: row.website,
      action,
      value: (JSON.parse(row.operation) as { value: string }).value,
      targetIds: row.pos_candidates.map(
        (c) => (JSON.parse(c) as { backend_node_id: string }).backend_node_id,
      ),
      targetRepr: row.target_action_reprs,
      description: descriptions[j],
      html: normalizeHtml(row.raw_html),
    });
    console.log(
      `${samples.length}/${picked.length} ${row.target_action_reprs} => ${descriptions[j]}`,
    );
  });
}

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(
  OUT_PATH,
  zlib.gzipSync(samples.map((s) => JSON.stringify(s)).join("\n") + "\n", { level: 9 }),
);
console.log(`wrote ${samples.length} samples to ${OUT_PATH} (${fs.statSync(OUT_PATH).size} bytes)`);
