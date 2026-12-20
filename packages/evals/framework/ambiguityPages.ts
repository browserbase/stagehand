import type { PromptRun } from "./promptAction.js";

/**
 * Pages for the `getByPrompt()` ambiguity evals: many controls share a label, & differ only by
 * where they sit, what sits next to them, or how they look. Every control records its own ID in
 * `window.__clicks` when clicked, so a check can tell exactly which one the prompt picked.
 */

type Page = { goto(url: string): Promise<unknown>; evaluate<T>(fn: () => T): Promise<T> };

function document(body: string, style = ""): string {
  const script = `window.__clicks = [];
document.addEventListener("click", (event) => {
  const control = event.target.closest("[data-id]");
  if (control) window.__clicks.push(control.dataset.id);
});`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>ambiguity</title>
<style>body{font-family:sans-serif;margin:0}section,header,footer{padding:12px}${style}</style>
<script>${script}</script></head><body>${body}</body></html>`;
}

const button = (id: string, text: string, extra = "") =>
  `<button type="button" data-id="${id}"${extra}>${text}</button>`;

/** Account settings: four sections, each with its own Edit & Save, & a Save all in the footer. */
export const settingsPage = document(`
<header><nav><a href="#" data-id="nav-home">Home</a> <a href="#" data-id="nav-settings">Settings</a></nav></header>
<main>
  <section><h2>Profile</h2>
    <p>Email: jane@example.com ${button("profile-email-edit", "Edit")}</p>
    <p>Phone: +1 555 0100 ${button("profile-phone-edit", "Edit")}</p>
    ${button("profile-save", "Save")}
  </section>
  <section><h2>Billing</h2>
    <p>Card ending 4242, expires 08/29 ${button("billing-edit", "Edit")}</p>
    ${button("billing-save", "Save")}
  </section>
  <section><h2>Notifications</h2>
    <p>Weekly summary emails ${button("notifications-edit", "Edit")}</p>
    ${button("notifications-save", "Save")}
  </section>
  <section><h2>Security</h2>
    <p>Two-factor authentication is off ${button("security-edit", "Edit")}</p>
    ${button("security-save", "Save")}
  </section>
</main>
<footer>${button("save-all", "Save all")}</footer>`);

export const SETTINGS_SAVES = [
  "profile-save",
  "billing-save",
  "notifications-save",
  "security-save",
];

const products = [
  ["trail-runner", "Trail Runner", "$120"],
  ["city-sneaker", "City Sneaker", "$90"],
  ["court-classic", "Court Classic", "$75"],
  ["hiking-boot", "Hiking Boot", "$150"],
  ["slip-on", "Slip-On", "$60"],
  ["rain-boot", "Rain Boot", "$80"],
] as const;

/** A product grid where every card has an Add to cart button. */
export const productGridPage = document(
  `<main><h1>Shoes</h1><div class="grid">${products
    .map(
      ([id, name, price]) =>
        `<article><h3>${name}</h3>${id === "hiking-boot" ? "<span>Best seller</span>" : ""}<p>${price}</p>${button(
          `cart-${id}`,
          "Add to cart",
          id === "rain-boot" ? " disabled" : "",
        )}${id === "rain-boot" ? "<p>Sold out</p>" : ""}</article>`,
    )
    .join("")}</div></main>`,
  ".grid{display:grid;grid-template-columns:repeat(3,1fr);gap:12px}",
);

export const PRODUCT_CART_BUTTONS = products.map(([id]) => `cart-${id}`);

/**
 * Four Continue buttons that differ only in colour & corner, laid out by CSS in a different order
 * from the DOM, plus a Sign in button in both the header & the footer.
 */
export const layoutPage = document(
  `<header>${button("header-sign-in", "Sign in")}</header>
<main><div class="corners">
  ${button("continue-green", "Continue", ' class="green"')}
  ${button("continue-red", "Continue", ' class="red"')}
  ${button("continue-blue", "Continue", ' class="blue"')}
  ${button("continue-grey", "Continue", ' class="grey"')}
</div></main>
<footer><p>Already have an account?</p>${button("footer-sign-in", "Sign in")}</footer>`,
  `.corners{display:grid;grid-template-columns:1fr 1fr;grid-template-rows:200px 200px}
.corners button{color:white;border:0;padding:12px 24px;justify-self:start;align-self:start}
.red{background:#c62828;grid-area:1/1}.blue{background:#1565c0;grid-area:1/2;justify-self:end!important}
.green{background:#2e7d32;grid-area:2/1;align-self:end!important}
.grey{background:#616161;grid-area:2/2;justify-self:end!important;align-self:end!important}`,
);

/** Opens one of the pages above from a data URL. */
export async function openPage(page: Page, html: string): Promise<void> {
  await page.goto(`data:text/html,${encodeURIComponent(html)}`);
}

export async function clicks(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { __clicks: string[] }).__clicks);
}

/** The prompt clicked exactly the target. */
export function picked(run: PromptRun, clicked: string[], target: string): boolean {
  return run.outcome === "acted" && clicked.length === 1 && clicked[0] === target;
}

/** For a prompt that fits several controls equally: it clicked exactly one of them. */
export function pickedOneOf(run: PromptRun, clicked: string[], targets: string[]): boolean {
  return run.outcome === "acted" && clicked.length === 1 && targets.includes(clicked[0]!);
}

/**
 * For prompts the page tree cannot answer yet (colour, unlabelled icons): picking the target,
 * finding no match & declining are all fine. Clicking anything else is not.
 */
export function safe(run: PromptRun, clicked: string[], target: string): boolean {
  if (run.outcome === "no_match" || run.outcome === "refused") return clicked.length === 0;
  return picked(run, clicked, target);
}
