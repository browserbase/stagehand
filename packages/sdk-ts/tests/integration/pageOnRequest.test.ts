import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Request, type Response, type Stagehand } from "../../src/index.js";
import { closeStagehand, createStagehand, firstPage } from "./_support.js";

describe("dedicated request callbacks", () => {
  let stagehand: Stagehand;
  let origin: string;
  const server = createServer((request, response) => {
    if (request.url === "/start") {
      response.writeHead(302, { Location: "/api" });
      response.end();
    } else if (request.url === "/api") {
      request.resume();
      request.on("end", () => {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end('{"ok":true}');
      });
    } else {
      response.end("<!doctype html><title>Request fixture</title>");
    }
  });
  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "0.0.0.0", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stagehand = await createStagehand();
  });
  afterAll(async () => {
    await closeStagehand(stagehand);
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("delivers each request once, including redirect hops, and links responses to requests", async () => {
    const page = await firstPage(stagehand);
    const requests: Request[] = [];
    const responses: Response[] = [];
    const subscription = await page.onRequest((request) => {
      expect(request).toBeInstanceOf(Request);
      requests.push(request);
    });
    const responseSubscription = await page.onResponse((response) => {
      responses.push(response);
    });
    try {
      const navigation = await page.goto(`${origin}/#top`, { waitUntil: "load" });
      const navigationRequest = await navigation?.request();
      expect(navigationRequest?.isNavigationRequest()).toBe(true);
      expect(navigationRequest?.resourceType()).toBe("document");
      expect(await navigation?.request()).toBe(navigationRequest);

      await page.evaluate(
        'fetch("/api", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: "x" }) }).then(r => r.text())',
      );
      await page.evaluate('fetch("/start").then(r => r.text())');
      await page.evaluate(
        'fetch("/api", { method: "PUT", body: new Uint8Array(200000).fill(0x61) }).then(r => r.text())',
      );
      await expect
        .poll(() => responses.filter((response) => response.url().endsWith("/api")).length)
        .toBe(3);

      const document = requests.find((request) => request.isNavigationRequest());
      expect(document?.url()).toBe(`${origin}/#top`);
      expect(document?.method()).toBe("GET");

      const posts = requests.filter((request) => request.method() === "POST");
      expect(posts).toHaveLength(1);
      expect(posts[0]!.resourceType()).toBe("fetch");
      expect(posts[0]!.headers()["content-type"]).toBe("application/json");
      await expect(posts[0]!.postDataJSON()).resolves.toEqual({ query: "x" });

      const puts = requests.filter((request) => request.method() === "PUT");
      expect(puts).toHaveLength(1);
      const largeBody = await puts[0]!.postDataBuffer();
      expect(largeBody?.length).toBe(200000);
      expect(largeBody?.every((byte) => byte === 0x61)).toBe(true);
      expect(posts[0]!.frameId()).toBeTruthy();

      const redirectHops = requests.filter(
        (request) => request.method() === "GET" && /\/(start|api)$/.test(request.url()),
      );
      expect(redirectHops.map((request) => new URL(request.url()).pathname)).toEqual([
        "/start",
        "/api",
      ]);

      const apiResponses = responses.filter((response) => response.url().endsWith("/api"));
      const apiRequests = await Promise.all(apiResponses.map((response) => response.request()));
      expect(apiRequests.map((request) => request?.method()).sort()).toEqual([
        "GET",
        "POST",
        "PUT",
      ]);
      const issuedPut = apiRequests.find((request) => request?.method() === "PUT");
      expect((await issuedPut?.postDataBuffer())?.length).toBe(200000);

      await subscription.unsubscribe();
      const count = requests.length;
      await page.evaluate('fetch("/api", { method: "POST" }).then(r => r.text())');
      await expect
        .poll(() => responses.filter((response) => response.url().endsWith("/api")).length)
        .toBe(4);
      expect(requests).toHaveLength(count);
    } finally {
      await subscription.unsubscribe();
      await responseSubscription.unsubscribe();
    }
  });
});
