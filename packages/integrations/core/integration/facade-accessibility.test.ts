import assert from "node:assert/strict";
import { createServer } from "node:http";
import { afterAll, beforeAll, describe, it, vi } from "vitest";
import { chromium, type Browser, type CDPSession, type Locator, type Page } from "playwright";
import { localBrowser, Stagehand, type StagehandBrowser } from "@browserbasehq/stagehand";
import {
  createPlaywrightCompatRuntime,
  type PlaywrightCompatRuntime,
} from "../src/facade/runtime.js";
import { StagehandFacadeTools, type StagehandFacadeRunReport } from "../src/facade/tools.js";

// Role matching in facade getByRole. Chrome's accessibility tree is the
// oracle, and native Playwright getByRole is a second one wherever it agrees.
// The fixtures give the runtime the server's native role matching
// (evaluateWithRoleMatches over a CDP session), as a Stagehand server does;
// the last tests run the facade on a real Stagehand session, and cover the
// in-page and snapshot path that servers without native matching still take.
// The Stagehand-session tests use the extension built into
// packages/sdk-ts/dist/extension, so run `pnpm build` first after changing
// packages/extension.

const { evaluateWithRoleMatches } = await import(
  new URL("../../../extension/understudy/roleMatchEvaluation.ts", import.meta.url).href
);
const { Progress } = await import(
  new URL("../../../extension/understudy/progress.ts", import.meta.url).href
);

let browser: Browser;
beforeAll(async () => {
  browser = await chromium.launch({
    ...(process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : { channel: process.env.PLAYWRIGHT_CHROMIUM_CHANNEL ?? "chrome" }),
    headless: true,
  });
});
afterAll(async () => {
  await browser?.close();
});

type FacadePage = Pick<Page, "getByRole" | "getByText" | "locator">;
type Role = Parameters<Page["getByRole"]>[0];

// A facade without native role matching: the in-page step, plus snapshot()
// when rawPage has one.
const inPageFacadeFor = async (page: Page, rawPage: unknown = page): Promise<FacadePage> => {
  const runtime = await createPlaywrightCompatRuntime({
    page: rawPage,
    context: { pages: async () => [rawPage], activePage: async () => rawPage },
  } as unknown as Parameters<typeof createPlaywrightCompatRuntime>[0]);
  return runtime.page as FacadePage;
};

type NativeFacade = {
  facade: FacadePage;
  runtime: PlaywrightCompatRuntime;
  evaluate: ReturnType<typeof vi.fn>;
};

// A facade with the server's native role matching, run over a CDP session in
// the page's main world.
const nativeFacadeFor = async (
  page: Page,
  cdp: CDPSession,
  // The CDP session the role matching uses, to interpose on its commands.
  session: unknown = cdp,
): Promise<NativeFacade> => {
  const contexts = new Map<number, string>();
  cdp.on("Runtime.executionContextCreated", ({ context }) => {
    if (context.auxData?.isDefault) contexts.set(context.id, String(context.auxData.frameId));
  });
  cdp.on("Runtime.executionContextDestroyed", ({ executionContextId }) =>
    contexts.delete(executionContextId),
  );
  cdp.on("Runtime.executionContextsCleared", () => contexts.clear());
  await cdp.send("Runtime.enable");
  const mainFrameId = (await cdp.send("Page.getFrameTree")).frameTree.frame.id;
  const evaluate = vi.fn(page.evaluate.bind(page));
  const rawPage = new Proxy(page, {
    get: (target, property) =>
      property === "pageId"
        ? "fixture"
        : property === "evaluate"
          ? evaluate
          : Reflect.get(target, property, target),
  });
  const runtime = await createPlaywrightCompatRuntime({
    page: rawPage,
    context: { pages: async () => [rawPage], activePage: async () => rawPage },
    evaluateWithRoleMatches: async (_pageId: string, queries: unknown[], source: string) => {
      const contextId = [...contexts].filter(([, frameId]) => frameId === mainFrameId).pop()?.[0];
      const progress = new Progress("role match", 0);
      try {
        return await evaluateWithRoleMatches(session, contextId, source, queries, progress);
      } finally {
        progress.dispose();
      }
    },
  } as unknown as Parameters<typeof createPlaywrightCompatRuntime>[0]);
  return { facade: runtime.page as FacadePage, runtime, evaluate };
};

const normalize = (value: string): string => value.replace(/\s+/gu, " ").trim();

// Chrome reports `image` (the ARIA 1.3 synonym of img) and `none` (the
// ARIA 1.1 synonym of presentation) where Playwright says img and presentation.
const CHROME_ROLE_SYNONYMS: Record<string, string> = { image: "img", none: "presentation" };

type AXEntry = { id: string; role: string; name: string; ignored: boolean };
type DOMNode = {
  backendNodeId: number;
  attributes?: string[];
  children?: DOMNode[];
  shadowRoots?: DOMNode[];
};

const chromeTree = async (cdp: CDPSession): Promise<AXEntry[]> => {
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true });
  const ids = new Map<number, string>();
  const visit = (node: DOMNode): void => {
    const attributes = node.attributes ?? [];
    for (let index = 0; index < attributes.length; index += 2) {
      if (attributes[index] === "id") ids.set(node.backendNodeId, attributes[index + 1] ?? "");
    }
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) visit(child);
  };
  visit(root as DOMNode);
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  return nodes.flatMap((node) => {
    const id = node.backendDOMNodeId === undefined ? undefined : ids.get(node.backendDOMNodeId);
    if (id === undefined) return [];
    const role = String(node.role?.value ?? "");
    return [
      {
        id,
        role: CHROME_ROLE_SYNONYMS[role] ?? role,
        name: normalize(String(node.name?.value ?? "")),
        ignored: node.ignored,
      },
    ];
  });
};

// Gives the body and every element in it an id so that element sets from
// Chrome, Playwright and the facade can be compared.
const identifyElements = (): void => {
  let next = 0;
  if (!document.body.id) document.body.id = "body";
  const visit = (root: Element | ShadowRoot): void => {
    for (const element of root.querySelectorAll("*")) {
      if (!element.id) element.id = `n${next++}`;
      if (element.shadowRoot) visit(element.shadowRoot);
    }
  };
  visit(document.body);
};

const idsOf = (locator: Locator): Promise<string[]> =>
  locator.evaluateAll((elements) => elements.map((element) => element.id).sort());

// Every fixture has one element with id="t" and documents the role Chrome
// gives it. getByRole(role) must return exactly the elements Chrome exposes
// with that role, #t among them unless the fixture is `excluded`.
type Fixture = {
  name: string;
  html: string;
  role: string;
  // Queries getByRole(role, { name: named }) and compares with the elements
  // whose name in Chrome's tree contains it, ignoring case, as Playwright
  // matches a string name.
  named?: string;
  // The page locale, for checks that lowercasing does not depend on it.
  locale?: string;
  // A script run after the markup is loaded.
  setup?: string;
  // Chrome does not expose #t with `role` (and `named`): it leaves #t out of
  // its tree or gives it another role or name, so the query must not return it.
  excluded?: true;
  // #t is excluded because it is hidden, so includeHidden finds it.
  hidden?: true;
  // Why native Playwright differs from Chrome.
  playwrightDiffers?: string;
  // Why native Playwright differs only with includeHidden.
  playwrightIncludeHiddenDiffers?: string;
};

const HIDDEN_NAME_TEXT = "with includeHidden, Playwright also names elements from hidden text";

const NO_GENERIC = "Playwright does not match implicit generic roles";
const TH_AS_CELL = "Playwright exposes a th outside thead as a cell";

const ROLE_FIXTURES: Fixture[] = [
  {
    name: "role=dialog",
    html: '<div id="t" role="dialog" aria-label="Prefs">x</div>',
    role: "dialog",
  },
  {
    name: "dialog element",
    html: '<dialog id="t" open aria-labelledby="h"><h2 id="h">Confirm</h2></dialog>',
    role: "dialog",
  },
  { name: "header is banner", html: '<div><header id="t">h</header></div>', role: "banner" },
  {
    name: "header inside article",
    html: '<article><header id="t">h</header></article>',
    role: "sectionheader",
    playwrightDiffers: "Playwright has no sectionheader role",
  },
  {
    name: "header inside role=main",
    html: '<div role="main"><header id="t">h</header></div>',
    role: "sectionheader",
    playwrightDiffers: "Playwright has no sectionheader role",
  },
  {
    name: "header inside a section with an explicit role is banner",
    html: '<section role="generic"><header id="t">h</header></section>',
    role: "banner",
  },
  {
    name: "header inside main with role=none is banner",
    html: '<main role="none"><header id="t">h</header></main>',
    role: "banner",
  },
  { name: "footer is contentinfo", html: '<footer id="t">f</footer>', role: "contentinfo" },
  {
    name: "footer inside main",
    html: '<main><footer id="t">f</footer></main>',
    role: "sectionfooter",
    playwrightDiffers: "Playwright has no sectionfooter role",
  },
  { name: "aside is complementary", html: '<aside id="t">a</aside>', role: "complementary" },
  {
    name: "unnamed aside inside section",
    html: '<section><aside id="t">a</aside></section>',
    role: "generic",
    playwrightDiffers: NO_GENERIC,
  },
  {
    name: "unnamed aside inside role=article",
    html: '<div role="article"><aside id="t">a</aside></div>',
    role: "generic",
    playwrightDiffers: NO_GENERIC,
  },
  {
    name: "named aside inside section",
    html: '<section><aside id="t" aria-label="Ads">a</aside></section>',
    role: "complementary",
  },
  {
    name: "named section is region",
    html: '<section id="t" aria-labelledby="h"><h2 id="h">News</h2></section>',
    role: "region",
  },
  {
    name: "unnamed section is generic",
    html: '<section id="t">s</section>',
    role: "generic",
    playwrightDiffers: NO_GENERIC,
  },
  { name: "article", html: '<article id="t">a</article>', role: "article" },
  { name: "hr is separator", html: '<hr id="t">', role: "separator" },
  {
    name: "optgroup is group",
    html: '<select><optgroup id="t" label="Fruit"><option>Apple</option></optgroup></select>',
    role: "group",
    playwrightDiffers: "Playwright does not expose optgroup",
  },
  {
    name: "progress is progressbar",
    html: '<progress id="t" value="1" max="2"></progress>',
    role: "progressbar",
  },
  { name: "meter", html: '<meter id="t" value="0.3"></meter>', role: "meter" },
  { name: "output is status", html: '<output id="t">42</output>', role: "status" },
  { name: "search element", html: '<search id="t"><input></search>', role: "search" },
  { name: "dt is term", html: '<dl><dt id="t">Term</dt><dd>Def</dd></dl>', role: "term" },
  {
    name: "dd is definition",
    html: '<dl><dt>Term</dt><dd id="t">Def</dd></dl>',
    role: "definition",
  },
  { name: "menu is list", html: '<menu id="t"><li>One</li></menu>', role: "list" },
  {
    name: "role=directory is list",
    html: '<ul id="t" role="directory"><li>One</li></ul>',
    role: "list",
    playwrightDiffers: "Playwright keeps the deprecated directory role",
  },
  { name: "p is paragraph", html: '<p id="t">Para</p>', role: "paragraph" },
  {
    name: "figure",
    html: '<figure id="t"><img alt="x" src="data:,"><figcaption>Chart</figcaption></figure>',
    role: "figure",
  },
  {
    name: "input with datalist is combobox",
    html: '<input id="t" list="l"><datalist id="l"><option value="a"></option></datalist>',
    role: "combobox",
  },
  {
    name: "input with missing datalist stays textbox",
    html: '<input id="t" list="missing">',
    role: "textbox",
  },
  {
    name: "input type named after an Object.prototype key is textbox",
    html: '<input id="t" type="constructor"><input type="toString">',
    role: "textbox",
  },
  {
    name: "decorative img is presentation",
    html: '<img id="t" alt="" src="data:,">',
    role: "img",
    excluded: true,
  },
  {
    name: "img with alt='' stays img when focusable or with global ARIA attributes",
    html: '<img id="t" alt="" tabindex="0" src="data:,"><img alt="" aria-describedby="d" src="data:,"><p id="d">x</p>',
    role: "img",
  },
  {
    name: "role=none removes an img",
    html: '<img id="t" role="none" alt="Pic" src="data:,">',
    role: "img",
    excluded: true,
  },
  {
    name: "role=presentation ignored on a button",
    html: '<button id="t" role="presentation">Go</button>',
    role: "button",
  },
  {
    name: "role=none ignored on a link",
    html: '<a id="t" role="none" href="#">Go</a>',
    role: "link",
  },
  {
    name: "role=none ignored on a focusable div",
    html: '<div id="t" role="none" tabindex="0">Go</div>',
    role: "generic",
    playwrightDiffers: NO_GENERIC,
  },
  {
    name: "first valid role token wins",
    html: '<div id="t" role="foo button">Go</div>',
    role: "button",
  },
  {
    name: "role tokens are case-insensitive",
    html: '<div id="t" role="BUTTON">Go</div>',
    role: "button",
    playwrightDiffers: "Playwright matches role tokens case-sensitively",
  },
  {
    name: "invalid role falls back to implicit",
    html: '<div id="t" role="foo">x</div>',
    role: "generic",
    playwrightDiffers: NO_GENERIC,
  },
  {
    name: "th scope=row is rowheader",
    html: '<table><tr><th id="t" scope="row">R</th><td>1</td></tr></table>',
    role: "rowheader",
  },
  {
    name: "th in a header row is columnheader",
    html: '<table><tr><th id="t">C</th></tr><tr><td>1</td></tr></table>',
    role: "columnheader",
    playwrightDiffers: TH_AS_CELL,
  },
  {
    name: "th in a data row is rowheader",
    html: '<table><tr><th>C</th><th>D</th></tr><tr><th id="t">R</th><td>1</td></tr></table>',
    role: "rowheader",
    playwrightDiffers: TH_AS_CELL,
  },
  {
    name: "th beside an empty td is columnheader",
    html: '<table><tr><td></td><th id="t">Jan</th><th>Feb</th></tr><tr><th>Rev</th><td>1</td><td>2</td></tr></table>',
    role: "columnheader",
    playwrightDiffers: TH_AS_CELL,
  },
  {
    name: "th beside a data cell is rowheader even in thead",
    html: '<table><thead><tr><th id="t">Q1</th> <td>1</td></tr></thead><tr><td>2</td><td>3</td></tr></table>',
    role: "rowheader",
    playwrightDiffers: "Playwright exposes every th in thead as a columnheader",
  },
  {
    name: "leading th in a row that ends in data cells is rowheader",
    html: '<table><tr><th id="t">Q1</th><th>North</th><td>10</td><td>20</td></tr></table>',
    role: "rowheader",
    playwrightDiffers: TH_AS_CELL,
  },
  {
    name: "th between two th is columnheader",
    html: '<table><tr><th>A</th><th id="t">B</th><th>C</th><td>1</td></tr></table>',
    role: "columnheader",
    playwrightDiffers: TH_AS_CELL,
  },
  {
    name: "whitespace between th cells counts as a sibling",
    html: '<table><tr><th>A</th> <th id="t">B</th> <th>C</th> <td>1</td></tr></table>',
    role: "rowheader",
    playwrightDiffers: TH_AS_CELL,
  },
  {
    name: "th in a row that starts with a non-empty td is rowheader",
    html: '<table><thead><tr><td><input type="checkbox"></td><th>Name</th><th>Email</th><th id="t">Role</th></tr></thead><tbody><tr><td><input type="checkbox"></td><td>a</td><td>b</td><td>c</td></tr></tbody></table>',
    role: "rowheader",
    playwrightDiffers: "Playwright exposes every th in thead as a columnheader",
  },
  {
    name: "td in a data table is cell",
    html: '<table><tr><th>H</th></tr><tr><td id="t">Val</td></tr></table>',
    role: "cell",
    playwrightDiffers: TH_AS_CELL,
  },
  {
    name: "cells of a presentational table are generic",
    html: '<table role="presentation"><tr><td>A</td><td id="t">B</td></tr></table>',
    role: "generic",
    playwrightDiffers: NO_GENERIC,
  },
  {
    name: "td in a grid is gridcell",
    html: '<table role="grid"><tr><td id="t">1</td></tr></table>',
    role: "gridcell",
  },
  {
    name: "select size>1 is listbox",
    html: '<select id="t" size="3"><option>a</option></select>',
    role: "listbox",
  },
  {
    name: "a without href is generic",
    html: '<a id="t">x</a>',
    role: "generic",
    playwrightDiffers: NO_GENERIC,
  },
  {
    name: "search input is searchbox",
    html: '<input id="t" type="search" placeholder="Find">',
    role: "searchbox",
  },
  {
    name: "details is group",
    html: '<details id="t"><summary>More</summary>x</details>',
    role: "group",
  },
  {
    name: "svg with a title is img",
    html: '<svg id="t"><title>Logo</title></svg>',
    role: "img",
  },
  {
    name: "hgroup is group",
    html: '<hgroup id="t"><h2>Title</h2><p>Subtitle</p></hgroup>',
    role: "group",
    playwrightDiffers: "Playwright gives hgroup no role",
  },
  {
    name: "s is deletion",
    html: '<s id="t">old price</s>',
    role: "deletion",
    playwrightDiffers: "Playwright gives s no role",
  },
  {
    name: "svg icon drawn with shapes is img",
    html: '<svg id="t"><defs><linearGradient id="g"><stop offset="0"></stop></linearGradient></defs><g><path d="M0 0L9 9"></path></g></svg>',
    role: "img",
  },
  {
    name: "svg with text content is not img",
    html: '<svg id="t"><text>Label</text></svg>',
    role: "img",
    excluded: true,
    playwrightDiffers: "Playwright exposes every outer svg as img",
  },
  {
    name: "option",
    html: '<select><option id="t">One <b>two</b></option></select>',
    role: "option",
  },
  { name: "heading", html: '<h3 id="t">Hello <em>world</em></h3>', role: "heading" },
  {
    name: "list items of a presentational list are presentational",
    html: '<ul role="presentation"><li id="t">Item</li></ul>',
    role: "listitem",
    excluded: true,
  },
  {
    name: "role=presentation applies to a disabled button",
    html: '<button id="t" disabled role="presentation">Go</button>',
    role: "button",
    excluded: true,
  },
  {
    name: "aria-hidden ancestor hides a button",
    html: '<div aria-hidden="true"><button id="t">Ghost</button></div>',
    role: "button",
    excluded: true,
    hidden: true,
  },
  {
    name: "aria-hidden is case-insensitive",
    html: '<div aria-hidden="TRUE"><button id="t">Ghost</button></div>',
    role: "button",
    excluded: true,
    hidden: true,
  },
  {
    name: "aria-hidden ignores surrounding whitespace",
    html: '<div aria-hidden=" true "><button id="t">Ghost</button></div>',
    role: "button",
    excluded: true,
    hidden: true,
    playwrightDiffers: "Playwright only accepts an exact aria-hidden value",
  },
  {
    name: "aria-hidden on body is ignored",
    html: '<button id="t">Go</button>',
    setup: "document.body.setAttribute('aria-hidden', 'true')",
    role: "button",
    playwrightDiffers: "Playwright applies aria-hidden on body",
  },
  {
    name: "aria-hidden on the root element is ignored",
    html: '<button id="t">Go</button>',
    setup: "document.documentElement.setAttribute('aria-hidden', 'true')",
    role: "button",
    playwrightDiffers: "Playwright applies aria-hidden on the root element",
  },
  {
    name: "display:none ancestor hides a button",
    html: '<div style="display:none"><button id="t">Gone</button></div>',
    role: "button",
    excluded: true,
    hidden: true,
  },
  {
    name: "visibility:hidden hides a button",
    html: '<button id="t" style="visibility:hidden">Away</button>',
    role: "button",
    excluded: true,
    hidden: true,
  },
  {
    name: "display:contents button is exposed",
    html: '<button id="t" style="display:contents">Save</button>',
    role: "button",
  },
  {
    name: "checkbox in a wrapping label",
    html: '<label><input type="checkbox" id="t"> Accept terms</label>',
    role: "checkbox",
  },
  {
    name: "display:contents with visibility:hidden hides a button",
    html: '<button id="t" style="display:contents;visibility:hidden">Away</button>',
    role: "button",
    excluded: true,
    hidden: true,
    playwrightDiffers: "Playwright ignores visibility on a display:contents element",
  },
  {
    name: "display:contents in the shadow root of a display:none host is hidden",
    html: '<div id="host" style="display:none"></div>',
    setup:
      "document.getElementById('host').attachShadow({ mode: 'open' }).innerHTML = '<button id=\"t\" style=\"display:contents\">Save</button>'",
    role: "button",
    excluded: true,
    hidden: true,
  },
  {
    name: "uppercase input type in a Turkish locale",
    html: '<input id="t" type="RADIO">',
    role: "radio",
    locale: "tr-TR",
  },
  {
    name: "uppercase role in a Turkish locale",
    html: '<div id="t" role="DIALOG">x</div>',
    role: "dialog",
    locale: "tr-TR",
    playwrightDiffers: "Playwright matches role tokens case-sensitively",
  },
  // Names: this step reads aria-labelledby, aria-label, labels, alt, button
  // values and title, plus the caption, legend and svg title that Chrome
  // uses for tables, fieldsets and svg.
  {
    name: "table named by its caption",
    html: '<table id="t"><caption>Sales</caption><tr><td>1</td></tr></table>',
    role: "table",
    named: "Sales",
  },
  {
    name: "a caption and an aria-label both match a table name",
    html:
      '<table id="t"><caption>Sales</caption><tr><td>1</td></tr></table>' +
      '<table aria-label="Sales archive"><tr><th>Year</th></tr><tr><td>2</td></tr></table>',
    role: "table",
    named: "Sales",
  },
  {
    name: "svg role=img named by its title",
    html: '<svg id="t" role="img"><title>Close</title><path d="M0 0L9 9"></path></svg>',
    role: "img",
    named: "Close",
  },
  {
    name: "svg icon named by its title",
    html: '<svg id="t"><title>Close</title><path d="M0 0L9 9"></path></svg>',
    role: "img",
    named: "Close",
  },
  {
    name: "fieldset named by its legend",
    html: '<fieldset id="t"><legend>Colour</legend><input></fieldset>',
    role: "group",
    named: "Colour",
  },
  {
    name: "fieldset role=group named by its legend",
    html: '<fieldset id="t" role="group"><legend>Colour</legend><input></fieldset>',
    role: "group",
    named: "Colour",
  },
  {
    name: "fieldset role=radiogroup named by its legend",
    html: '<fieldset id="t" role="radiogroup"><legend>Colour</legend><input type="radio"></fieldset>',
    role: "radiogroup",
    named: "Colour",
  },
  {
    name: "a legend that is not a child does not name a fieldset",
    html: '<fieldset id="t"><div><legend>Colour</legend></div><input></fieldset>',
    role: "group",
    named: "Colour",
    excluded: true,
  },
  {
    name: "icon button named by its img alt",
    html: '<button id="t"><img alt="Close" src="data:,"></button>',
    role: "button",
    named: "Close",
  },
  {
    name: "icon link named by its img alt",
    html: '<a id="t" href="#"><img alt="Home" src="data:,"></a>',
    role: "link",
    named: "Home",
  },
  {
    name: "image input named by its alt",
    html: '<input id="t" type="image" alt="Go" src="data:,">',
    role: "button",
    named: "Go",
  },
  {
    name: "textbox named by its placeholder",
    html: '<input id="t" placeholder="Search docs">',
    role: "textbox",
    named: "Search docs",
  },
  {
    name: "aria-labelledby beats aria-label",
    html: '<span id="l">Real name</span><button id="t" aria-labelledby="l" aria-label="Wrong name">x</button>',
    role: "button",
    named: "Real name",
  },
  {
    name: "aria-label overridden by aria-labelledby does not match",
    html: '<span id="l">Real name</span><button id="t" aria-labelledby="l" aria-label="Wrong name">x</button>',
    role: "button",
    named: "Wrong name",
    excluded: true,
  },
  {
    name: "aria-hidden text is left out of a name",
    playwrightIncludeHiddenDiffers: HIDDEN_NAME_TEXT,
    html: '<button id="t">Save<span aria-hidden="true"> draft icon</span></button>',
    role: "button",
    named: "draft icon",
    excluded: true,
  },
  {
    name: "display:none text is left out of a name",
    playwrightIncludeHiddenDiffers: HIDDEN_NAME_TEXT,
    html: '<button id="t">Pay<span style="display:none"> secret</span></button>',
    role: "button",
    named: "secret",
    excluded: true,
  },
  {
    name: "style text is left out of a name",
    playwrightIncludeHiddenDiffers: HIDDEN_NAME_TEXT,
    html: '<button id="t"><style>.x { color: red }</style>Go</button>',
    role: "button",
    named: "color",
    excluded: true,
  },
  {
    name: "whitespace-only aria-label is ignored",
    html: '<button id="t" aria-label="   ">Submit</button>',
    role: "button",
    named: "Submit",
  },
  {
    name: "textarea named by its title",
    html: '<textarea id="t" title="Notes">draft text</textarea>',
    role: "textbox",
    named: "Notes",
  },
  {
    name: "textarea content is not its name",
    html: '<textarea id="t" title="Notes">draft text</textarea>',
    role: "textbox",
    named: "draft",
    excluded: true,
  },
];

type Oracles = {
  page: Page;
  facade: FacadePage;
  // Chrome's role for #t, or undefined when Chrome leaves #t out of its tree.
  chromeRole: string | undefined;
  // Chrome's name for #t.
  chromeName: string;
  // Ids Chrome exposes with a role, and a name containing `named` if given.
  chromeIds: (role: string, named?: string) => string[];
};

const nameMatches = (name: string, named: string | undefined): boolean =>
  named === undefined || name.toLowerCase().includes(normalize(named).toLowerCase());

const withFixture = async (
  fixture: Fixture,
  check: (oracles: Oracles) => Promise<void>,
): Promise<void> => {
  const page = await browser.newPage(fixture.locale ? { locale: fixture.locale } : {});
  const cdp = await page.context().newCDPSession(page);
  try {
    await page.setContent(`<!doctype html><body>${fixture.html}</body>`);
    if (fixture.setup) await page.evaluate(fixture.setup);
    await page.evaluate(identifyElements);
    const tree = await chromeTree(cdp);
    const node = tree.find((entry) => entry.id === "t");
    await check({
      page,
      facade: (await nativeFacadeFor(page, cdp)).facade,
      chromeRole: !node || node.ignored ? undefined : node.role,
      chromeName: node?.name ?? "",
      chromeIds: (role, named) =>
        tree
          .filter(
            (entry) => !entry.ignored && entry.role === role && nameMatches(entry.name, named),
          )
          .map((entry) => entry.id)
          .sort(),
    });
  } finally {
    await cdp.detach();
    await page.close();
  }
};

// Chrome is not pinned, so when it no longer gives #t the documented role the
// fixture is skipped with a note instead of failing.
const chromeMismatch = (
  fixture: Fixture,
  chromeRole: string | undefined,
  chromeName: string,
): string | undefined => {
  const matches = chromeRole === fixture.role && nameMatches(chromeName, fixture.named);
  if (fixture.excluded ? !matches : matches) return;
  const expected = fixture.named ? `${fixture.role} "${fixture.named}"` : fixture.role;
  const reported = chromeRole ? `${chromeRole} "${chromeName}"` : "no role";
  const documented = fixture.excluded ? `anything but ${expected}` : expected;
  return `Chrome ${browser.version()} reports ${reported} for #t, not ${documented}`;
};

// The facade must return the same elements as Chrome and, unless the fixture
// says otherwise, native Playwright, by default and with includeHidden.
// Returns a note when the Chrome comparison was skipped.
const checkRoleQuery = async (
  fixture: Fixture,
  { page, facade, chromeRole, chromeName, chromeIds }: Oracles,
): Promise<string | undefined> => {
  const role = fixture.role as Role;
  const name = fixture.named === undefined ? {} : { name: fixture.named };
  const label = `getByRole(${JSON.stringify(role)}${
    fixture.named === undefined ? "" : `, { name: ${JSON.stringify(fixture.named)} }`
  })`;
  const facadeIds = await idsOf(facade.getByRole(role, name));
  const withHidden = await idsOf(facade.getByRole(role, { ...name, includeHidden: true }));
  const mismatch = chromeMismatch(fixture, chromeRole, chromeName);
  if (!mismatch) {
    assert.deepEqual(
      facadeIds,
      chromeIds(fixture.role, fixture.named),
      `facade ${label} differs from Chrome`,
    );
    assert.equal(
      withHidden.includes("t"),
      !fixture.excluded || Boolean(fixture.hidden),
      `facade ${label} with includeHidden`,
    );
  }
  if (!fixture.playwrightDiffers) {
    assert.deepEqual(
      facadeIds,
      await idsOf(page.getByRole(role, name)),
      `facade ${label} differs from Playwright`,
    );
    if (!fixture.playwrightIncludeHiddenDiffers) {
      assert.deepEqual(
        withHidden,
        await idsOf(page.getByRole(role, { ...name, includeHidden: true })),
        `facade ${label} with includeHidden differs from Playwright`,
      );
    }
  }
  return mismatch;
};

describe("facade getByRole matches Chrome and Playwright", () => {
  it.concurrent.for(ROLE_FIXTURES)("$name", (fixture, { skip }) =>
    withFixture(fixture, async (oracles) => {
      const note = await checkRoleQuery(fixture, oracles);
      if (note) skip(note);
    }),
  );
});

describe("facade getByRole finds what Chrome exposes", () => {
  it("resolves landmark, image and hidden roles through the public locator API", async () => {
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    try {
      await page.setContent(`
        <header id="site-header"><a href="#" id="home">Home</a></header>
        <main>
          <img id="spacer" alt="" src="data:," width="16" height="16">
          <img id="logo" alt="Logo" src="data:,">
          <div aria-hidden="true"><button id="ghost">Ghost</button></div>
          <div><button id="presentational" role="presentation">Menu</button></div>
          <select id="size"><option id="small">Small</option></select>
        </main>
        <div role="dialog" id="dialog">
          <button id="close" onclick="this.dataset.clicked = 'yes'">Close</button>
        </div>
        <footer id="site-footer">© Example</footer>
      `);
      const { facade } = await nativeFacadeFor(page, cdp);
      const ids = (locator: ReturnType<FacadePage["getByRole"]>) =>
        locator.evaluateAll((els) => els.map((el) => el.id));

      await facade.getByRole("dialog").getByRole("button").click({ timeout: 5000 });
      assert.equal(await page.locator("#close").getAttribute("data-clicked"), "yes");

      assert.deepEqual(await ids(facade.getByRole("banner")), ["site-header"]);
      assert.deepEqual(await ids(facade.getByRole("contentinfo")), ["site-footer"]);
      assert.deepEqual(await ids(facade.locator("main").getByRole("img")), ["logo"]);
      // Chrome leaves presentational elements out of its tree, so native
      // matching, like the SDK's getByRole, finds none (Playwright finds #spacer).
      assert.deepEqual(await ids(facade.locator("main").getByRole("presentation")), []);
      assert.deepEqual(await ids(facade.getByRole("option")), ["small"]);
      assert.deepEqual(await ids(facade.locator("main").getByRole("button")), ["presentational"]);
      assert.deepEqual(
        await ids(facade.locator("main").getByRole("button", { includeHidden: true })),
        ["ghost", "presentational"],
      );
    } finally {
      await cdp.detach();
      await page.close();
    }
  });
});

// Stands in for a Stagehand page: snapshot() lists Chrome's accessibility
// tree in the "[id] role: name" format, with an xpath for each node.
const snapshotPage = (page: Page, cdp: CDPSession) => ({
  url: () => page.url(),
  evaluate: page.evaluate.bind(page),
  snapshot: async () => {
    const entries = (await chromeTree(cdp)).filter((entry) => !entry.ignored);
    return {
      formattedTree: entries
        .map((entry) => `[${entry.id}] ${entry.role}: ${entry.name}`)
        .join("\n"),
      xpathMap: Object.fromEntries(entries.map((entry) => [entry.id, `//*[@id="${entry.id}"]`])),
    };
  },
});

describe("facade getByRole without native role matching", () => {
  it("answers from the snapshot only when the page step finds nothing", async () => {
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    try {
      await page.setContent(`
        <input id="q" placeholder="Search products">
        <label>Upload receipt <input id="file" type="file"></label>
        <fieldset id="ship"><legend>Shipping</legend><input></fieldset>
        <fieldset id="bill"><legend>Billing</legend><label><input type="checkbox"> Same as shipping</label></fieldset>
        <article id="a1" aria-label="News">x</article>
        <article id="a2">Old news here</article>
      `);
      const pageStep = await inPageFacadeFor(page);
      const facade = await inPageFacadeFor(page, snapshotPage(page, cdp));
      // The page step does not read placeholders or legends and gives a file
      // input or an article no role, so those are found through Chrome's tree. The fieldset
      // and article names come from markup, not from content, so "Same as
      // shipping" and "Old news here" do not match.
      for (const [role, name, expected, inPage] of [
        ["textbox", "Search products", ["q"], []],
        ["button", "Upload receipt", ["file"], []],
        ["group", "Shipping", ["ship"], []],
        ["article", "News", ["a1"], []],
      ] as const) {
        const native = await idsOf(page.getByRole(role, { name }));
        const actual = await idsOf(facade.getByRole(role, { name }));
        const withoutSnapshot = await idsOf(pageStep.getByRole(role, { name }));
        assert.deepEqual(
          { role, name, native, actual, withoutSnapshot },
          { role, name, native: expected, actual: expected, withoutSnapshot: inPage },
        );
      }
    } finally {
      await cdp.detach();
      await page.close();
    }
  });
});

describe("facade getByRole with native role matching", () => {
  it("answers from Chrome's tree without the in-page step or the snapshot", async () => {
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    try {
      await page.setContent(`
        <div aria-hidden="true"><button id="ghost">Ghost</button></div>
        <button id="close"><img alt="Close" src="data:,"></button>
      `);
      const { facade, runtime, evaluate } = await nativeFacadeFor(page, cdp);
      evaluate.mockClear();
      assert.deepEqual(await idsOf(facade.getByRole("button")), ["close"]);
      assert.deepEqual(await idsOf(facade.getByRole("button", { name: "Close" })), ["close"]);
      assert.equal(evaluate.mock.calls.length, 0, "the plan ran through page.evaluate");
      const { calls } = runtime.telemetry();
      assert.equal(calls["locator.getByRole.native"], 2);
      assert.equal(calls["locator.getByRole.accessibilityTree"], undefined);
      // The in-page step, for contrast, matches the aria-hidden button and
      // cannot name the icon button.
      const inPage = await inPageFacadeFor(page);
      assert.deepEqual(await idsOf(inPage.getByRole("button")), ["close", "ghost"]);
      assert.deepEqual(await idsOf(inPage.getByRole("button", { name: "Close" })), []);
    } finally {
      await cdp.detach();
      await page.close();
    }
  });

  it("resolves again when a navigation destroys the execution context mid-resolution", async () => {
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    try {
      await page.setContent('<button id="old">Old</button>');
      let navigations = 0;
      // The first accessibility query navigates the page first, as a click
      // that submits a form would while the next locator resolves.
      const session = {
        on: cdp.on.bind(cdp),
        off: cdp.off.bind(cdp),
        send: async (method: string, params?: object) => {
          if (method === "Accessibility.queryAXTree" && navigations++ === 0) {
            await page.goto('data:text/html,<button id="new">New</button>');
          }
          return cdp.send(method as never, params as never);
        },
      };
      const { facade, runtime } = await nativeFacadeFor(page, cdp, session);
      assert.deepEqual(await idsOf(facade.getByRole("button", { name: "New" })), ["new"]);
      assert.equal(runtime.telemetry().misses["getByRole.native:resolveRetry"], 1);
    } finally {
      await cdp.detach();
      await page.close();
    }
  });

  it("runs a page function that navigates exactly once", async () => {
    const hits: string[] = [];
    const server = createServer((request, response) => {
      hits.push(request.url ?? "");
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(request.url === "/" ? "<button>Go</button>" : "<p>Acted</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    try {
      await page.goto(`http://127.0.0.1:${port}/`);
      const { facade, runtime } = await nativeFacadeFor(page, cdp);
      const acting = facade.getByRole("button", { name: "Go" }) as unknown as Locator;
      await assert.rejects(
        acting.evaluate(() => {
          location.href = "/acted";
          return new Promise(() => {});
        }),
        /execution context was destroyed/u,
      );
      await page.waitForURL("**/acted");
      assert.deepEqual(
        hits.filter((url) => url === "/acted"),
        ["/acted"],
      );
      assert.equal(runtime.telemetry().misses["getByRole.native:resolveRetry"], undefined);
    } finally {
      await cdp.detach();
      await page.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps scopes, filters, positions, labels, states and strict mode", async () => {
    const page = await browser.newPage();
    const cdp = await page.context().newCDPSession(page);
    try {
      await page.setContent(`
        <section id="shipping" aria-label="Shipping"><h2>Shipping</h2>
          <label>Street <input id="ship-street"></label>
          <button id="ship-close"><img alt="Close" src="data:,"></button>
          <input type="checkbox" id="ship-gift" aria-label="Gift" checked>
        </section>
        <section id="billing" aria-label="Billing"><h2>Billing</h2>
          <label>Street <input id="bill-street"></label>
          <button id="bill-close"><img alt="Close" src="data:,"></button>
          <input type="checkbox" id="bill-gift" aria-label="Gift">
          <button id="bill-more" aria-expanded="false" disabled>More</button>
        </section>
        <ul><li id="one">One <button id="b1">Edit</button></li><li id="two">Two <button id="b2">Edit</button></li></ul>
        <h3 id="h3">Level three</h3>
      `);
      const { facade } = await nativeFacadeFor(page, cdp);
      const close = facade.getByRole("button", { name: "Close" });
      const cases: Array<[string, Locator, string[]]> = [
        [
          "role in a css scope",
          facade.locator("#billing").getByRole("button", { name: "Close" }),
          ["bill-close"],
        ],
        [
          "role in a role scope",
          facade.getByRole("region", { name: "Billing" }).getByRole("button", { name: "Close" }),
          ["bill-close"],
        ],
        [
          "role after a text step",
          facade.getByText("Billing", { exact: true }).locator("..").getByRole("checkbox"),
          ["bill-gift"],
        ],
        [
          "filter has role",
          facade.locator("section").filter({ has: facade.getByRole("button", { name: "More" }) }),
          ["billing"],
        ],
        [
          "filter hasNot role with state",
          facade
            .locator("section")
            .filter({ hasNot: facade.getByRole("checkbox", { checked: true }) }),
          ["billing"],
        ],
        [
          "filter hasText then role",
          facade.getByRole("listitem").filter({ hasText: "Two" }).getByRole("button"),
          ["b2"],
        ],
        ["first", close.first(), ["ship-close"]],
        ["nth", close.nth(1), ["bill-close"]],
        ["last", close.last(), ["bill-close"]],
        [
          "regular-expression name",
          facade.getByRole("button", { name: /^clo/i }),
          ["bill-close", "ship-close"],
        ],
        ["checked", facade.getByRole("checkbox", { checked: true }), ["ship-gift"]],
        ["unchecked", facade.getByRole("checkbox", { checked: false }), ["bill-gift"]],
        ["disabled", facade.getByRole("button", { disabled: true }), ["bill-more"]],
        ["expanded", facade.getByRole("button", { expanded: false }), ["bill-more"]],
        ["level", facade.getByRole("heading", { level: 3 }), ["h3"]],
        ["getByLabel", facade.locator("#billing").getByLabel("Street"), ["bill-street"]],
      ] as unknown as Array<[string, Locator, string[]]>;
      for (const [name, locator, expected] of cases) {
        assert.deepEqual(await idsOf(locator), expected, name);
      }
      await assert.rejects(
        (close as unknown as Locator).textContent({ timeout: 500 }),
        /strict mode violation: 2 elements matched/u,
      );
    } finally {
      await cdp.detach();
      await page.close();
    }
  });

  it("in a Stagehand session, runs an acting function once and resolves again after reloads", async () => {
    const hits: string[] = [];
    const server = createServer((request, response) => {
      hits.push(request.url ?? "");
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/reloading") {
        // Reloads every 60 ms, so role resolution often loses its context.
        response.end(
          "<button>Stay</button><script>setTimeout(() => location.reload(), 60)</script>",
        );
        return;
      }
      response.end(request.url === "/" ? "<button>Go</button>" : "<p>Acted</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    let stagehandBrowser: StagehandBrowser | undefined;
    let stagehand: Stagehand | undefined;
    const reports: StagehandFacadeRunReport[] = [];
    try {
      stagehandBrowser = await localBrowser.launch({ headless: true });
      stagehand = await Stagehand.create({
        browser: stagehandBrowser,
        model: { generate: vi.fn() },
        logging: { level: "off" },
      });
      const tools = new StagehandFacadeTools(stagehand, {
        onRunReport: (report) => reports.push(report),
      });
      await tools.run(`await page.goto("${origin}/");`);
      await assert.rejects(
        tools.run(`
          await page.getByRole("button", { name: "Go" }).evaluate(() => {
            location.href = "/acted";
            return new Promise(() => {});
          });
        `),
        /Role matching failed: the execution context was destroyed/u,
      );
      assert.deepEqual(
        hits.filter((url) => url === "/acted"),
        ["/acted"],
      );
      assert.equal(reports.at(-1)!.telemetry.misses["getByRole.native:resolveRetry"], undefined);

      // Role resolution that loses the context is resolved again, and never
      // waits for the batch deadline. A loss while the count itself runs is
      // reported, not retried, as for any page function.
      await tools.run(`await page.goto("${origin}/reloading");`);
      // Batches of queries until one has succeeded and one resolution was
      // retried, within a time cap, so a slow machine only takes longer.
      const startedAt = Date.now();
      const outcomes: Array<number | string> = [];
      let retries = 0;
      while (Date.now() - startedAt < 12_000 && !(retries > 0 && outcomes.includes(1))) {
        outcomes.push(
          ...((await tools.run(`
            const outcomes = [];
            for (let i = 0; i < 10; i++) {
              try {
                outcomes.push(await page.getByRole("button", { name: "Stay" }).count());
              } catch (error) {
                outcomes.push(error.message);
              }
            }
            return outcomes;
          `)) as Array<number | string>),
        );
        retries += reports.at(-1)!.telemetry.misses["getByRole.native:resolveRetry"] ?? 0;
      }
      assert.ok(Date.now() - startedAt < 15_000, `took ${Date.now() - startedAt} ms`);
      for (const outcome of outcomes) {
        if (outcome !== 1)
          assert.match(
            String(outcome),
            /^Role matching failed: the execution context was destroyed$/u,
          );
      }
      assert.ok(outcomes.includes(1), JSON.stringify(outcomes));
      assert.ok(retries > 0, `no resolution was retried in ${outcomes.length} queries`);
    } finally {
      try {
        await stagehand?.close();
      } finally {
        try {
          await stagehandBrowser?.close();
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    }
  }, 60_000);

  it("runs through a Stagehand session, in the page, closed shadow roots and frames", async () => {
    let port = 0;
    const server = createServer((request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      if (request.url === "/frame") {
        response.end(`
          <button id="go"><img alt="Go" src="data:,"></button>
          <input type="checkbox" aria-label="Agree" checked><input type="checkbox" aria-label="Spam">`);
        return;
      }
      response.end(`
        <button id="top" onclick="this.dataset.clicked = 'yes'"><img alt="Close" src="data:,"></button>
        <div aria-hidden="true"><button>Ghost</button></div>
        <div id="host"></div>
        <script>
          document.querySelector('#host').attachShadow({ mode: 'closed' }).innerHTML =
            '<button aria-label="Shadow close">x</button>';
        </script>
        <iframe id="f" src="/frame"></iframe>`);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    port = (server.address() as { port: number }).port;
    let stagehandBrowser: StagehandBrowser | undefined;
    let stagehand: Stagehand | undefined;
    const reports: StagehandFacadeRunReport[] = [];
    try {
      stagehandBrowser = await localBrowser.launch({ headless: true });
      stagehand = await Stagehand.create({
        browser: stagehandBrowser,
        model: { generate: vi.fn() },
        logging: { level: "off" },
      });
      const tools = new StagehandFacadeTools(stagehand, {
        onRunReport: (report) => reports.push(report),
      });
      await tools.run(`await page.goto("http://127.0.0.1:${port}/");`);
      const result = await tools.run(`
        await page.getByRole("button", { name: "Close", exact: true }).click();
        const frame = page.frameLocator("#f");
        return [
          await page.getByRole("button").count(),
          await page.getByRole("button", { name: "close" }).count(),
          await page.locator("#host").getByRole("button", { name: "Shadow close" }).count(),
          await page.evaluate(() => document.querySelector("#top").dataset.clicked),
          await frame.getByRole("button", { name: "Go" }).count(),
          await frame.getByRole("checkbox", { checked: true }).count(),
          await frame.getByRole("checkbox").nth(1).isChecked(),
        ];
      `);
      assert.deepEqual(result, [2, 2, 1, "yes", 1, 1, false]);
      const calls = reports.at(-1)!.telemetry.calls;
      assert.ok((calls["locator.getByRole.native"] ?? 0) > 0, JSON.stringify(calls));
      assert.ok((calls["frameLocator.getByRole.native"] ?? 0) > 0, JSON.stringify(calls));
      assert.equal(calls["locator.getByRole.accessibilityTree"], undefined);
      assert.equal(calls["frameLocator.accessibilityTree"], undefined);
    } finally {
      try {
        await stagehand?.close();
      } finally {
        try {
          await stagehandBrowser?.close();
        } finally {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    }
  }, 60_000);
});
