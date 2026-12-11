import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { localBrowser, Stagehand } from "@browserbasehq/stagehand";

const form = `<!doctype html>
<meta charset="utf-8">
<title>Order submission demo</title>
<form>
  <label>Order reference <input name="reference" required></label>
  <button>Submit order</button>
</form>
<p id="status" role="status"></p>
<script>
  const form = document.querySelector("form");
  const status = document.querySelector("#status");
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    status.dataset.state = "pending";
    status.textContent = "Submitting";
    try {
      const reply = await fetch("/orders", {
        method: "POST",
        body: new URLSearchParams(new FormData(form)),
      });
      if (!reply.ok) throw new Error("Submission failed");
      await reply.text();
      status.textContent = "Order confirmed";
      status.dataset.state = "confirmed";
    } catch {
      status.textContent = "No confirmation received";
      status.dataset.state = "missing";
    }
  });
</script>`;

// The toy server accepts duplicates. It drops the first response per reference
// after recording the order, so the browser cannot tell whether the write happened.
const orders = new Map<string, number>();
const server = createServer(async (request, response) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (request.method === "GET" && url.pathname === "/") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(form);
  } else if (request.method === "POST" && url.pathname === "/orders") {
    let body = "";
    for await (const chunk of request) body += chunk;
    const reference = new URLSearchParams(body).get("reference");
    if (!reference) {
      response.writeHead(400).end();
      return;
    }
    const count = (orders.get(reference) ?? 0) + 1;
    orders.set(reference, count);
    if (count === 1) {
      // Send headers before cutting the body short. Chrome can transparently
      // retry a connection closed before it has seen any response bytes.
      const socket = response.socket;
      response.writeHead(201, { "Content-Length": 2, Connection: "close" });
      response.write("x", () => socket?.end());
      return;
    }
    response.writeHead(201).end("OK");
  } else if (request.method === "GET" && url.pathname === "/orders") {
    const count = orders.get(url.searchParams.get("reference") ?? "") ?? 0;
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ count }));
  } else {
    response.writeHead(404).end();
  }
});

try {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;

  async function orderCount(reference: string): Promise<number> {
    const url = new URL("/orders", origin);
    url.searchParams.set("reference", reference);
    const response = await fetch(url);
    assert(response.ok, "Order lookup failed");
    const { count } = (await response.json()) as { count: number };
    assert(Number.isInteger(count) && count >= 0, "Invalid order count");
    return count;
  }

  const browser = await localBrowser.launch({ headless: true });
  try {
    const stagehand = await Stagehand.create({ browser });
    try {
      const page = await stagehand.browser.context.newPage(origin);

      async function submit(reference: string) {
        await page.locator("input[name=reference]").fill(reference);
        await page.locator("button").click();
        await page.waitForSelector("#status:is([data-state=missing], [data-state=confirmed])", {
          timeout: 5_000,
        });
        return page.evaluate(() => document.querySelector("#status")?.getAttribute("data-state"));
      }

      const blindRetry = "order-blind-retry";
      assert.equal(await submit(blindRetry), "missing");
      assert.equal(await submit(blindRetry), "confirmed");
      const duplicateCount = await orderCount(blindRetry);
      assert.equal(duplicateCount, 2, "A blind retry should demonstrate a duplicate");

      const checkedRetry = "order-checked-retry";
      await page.goto(origin);
      if ((await submit(checkedRetry)) === "missing" && (await orderCount(checkedRetry)) === 0) {
        await submit(checkedRetry);
      }
      const verifiedCount = await orderCount(checkedRetry);
      assert.equal(verifiedCount, 1, "Checking the reference should leave exactly one order");

      console.log(JSON.stringify({ blindRetry: duplicateCount, checkedRetry: verifiedCount }));
    } finally {
      await stagehand.close();
    }
  } finally {
    await browser.close();
  }
} finally {
  if (server.listening) {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}
