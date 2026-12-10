import { expect, test } from "@playwright/test";
import { V3 } from "../../lib/v3/v3.js";
import { v3DynamicTestConfig } from "./v3.dynamic.config.js";
import { closeV3 } from "./testUtils.js";

/**
 * The snapshot emits `/tag[n]` XPaths. Chrome's native XPath never matches an
 * unprefixed name test against an SVG element, so those paths used to resolve
 * only when the page happened to contain a shadow root.
 */

const fixture = (withShadowRoot: boolean) =>
  `data:text/html,${encodeURIComponent(`<!doctype html>
<html>
  <head><title>ready</title></head>
  <body>
    <header>
      <div id="profile" onclick="document.title = 'clicked'">
        <span aria-hidden="true"></span>
        <svg role="img" aria-label="Profile" width="24" height="24">
          <circle cx="12" cy="12" r="10"></circle>
          <foreignObject width="24" height="24"><p>label</p></foreignObject>
        </svg>
      </div>
    </header>
    ${
      withShadowRoot
        ? `<div id="host"></div>
    <script>document.getElementById("host").attachShadow({ mode: "open" });</script>`
        : ""
    }
  </body>
</html>`)}`;

const div = "/html[1]/body[1]/header[1]/div[1]";

test.describe("Locator XPaths for SVG elements", () => {
  let v3: V3;

  test.beforeEach(async () => {
    v3 = new V3(v3DynamicTestConfig);
    await v3.init();
  });

  test.afterEach(async () => {
    await closeV3(v3);
  });

  for (const withShadowRoot of [false, true]) {
    const label = withShadowRoot ? "with" : "without";

    test(`resolves and clicks a snapshot XPath ${label} a shadow root`, async () => {
      const page = v3.context.pages()[0];
      await page.goto(fixture(withShadowRoot));

      const svg = page.mainFrame().locator(`xpath=${div}/svg[1]`);
      expect(await svg.count()).toBe(1);

      await svg.click();
      expect(await page.title()).toBe("clicked");
    });

    test(`resolves XPaths below the svg ${label} a shadow root`, async () => {
      const page = v3.context.pages()[0];
      await page.goto(fixture(withShadowRoot));
      const frame = page.mainFrame();

      expect(await frame.locator(`xpath=${div}/svg[1]/circle[1]`).count()).toBe(
        1,
      );
      expect(
        await frame
          .locator(`xpath=${div}/svg[1]/foreignobject[1]/p[1]`)
          .textContent(),
      ).toBe("label");
    });
  }

  // The composed traversal used to drop local-name(), turning this into
  // `*[1]` and resolving the <span> whenever the page had a shadow root.
  for (const withShadowRoot of [false, true]) {
    const label = withShadowRoot ? "with" : "without";

    test(`resolves a local-name() XPath to the svg ${label} a shadow root`, async () => {
      const page = v3.context.pages()[0];
      await page.goto(fixture(withShadowRoot));

      const svg = page
        .mainFrame()
        .locator(`xpath=${div}/*[local-name()='svg'][1]`);

      expect(await svg.count()).toBe(1);
      expect(await svg.innerHtml()).toContain("<circle");
    });
  }

  test("keeps a stale tag-and-index XPath a miss", async () => {
    const page = v3.context.pages()[0];
    await page.goto(fixture(false));
    const frame = page.mainFrame();

    expect(await frame.locator(`xpath=${div}/svg[2]`).count()).toBe(0);
    expect(await frame.locator(`xpath=${div}/span[1]/svg[1]`).count()).toBe(0);
    expect(await frame.locator(`xpath=${div}/a[1]`).count()).toBe(0);
  });

  test("leaves XPaths outside the snapshot shape to native semantics", async () => {
    const page = v3.context.pages()[0];
    await page.goto(fixture(false));
    const frame = page.mainFrame();

    expect(await frame.locator("xpath=//svg").count()).toBe(0);
    expect(await frame.locator(`xpath=${div}/svg[@role='img']`).count()).toBe(
      0,
    );
  });
});
