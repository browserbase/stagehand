import http from "node:http";
import net from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";

import { tailCdp } from "../src/lib/driver/cdp-tail.js";

const servers: net.Server[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  return (server.address() as net.AddressInfo).port;
}

async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("tailCdp", () => {
  it("rejects with cdp_unreachable when nothing is listening", async () => {
    const port = await closedPort();

    await expect(tailCdp(`ws://127.0.0.1:${port}/devtools/browser/x`)).rejects.toMatchObject({
      code: "cdp_unreachable",
      message: expect.stringContaining("ECONNREFUSED"),
    });
  });

  it("rejects with cdp_unreachable when the endpoint refuses the WebSocket upgrade", async () => {
    const port = await listen(
      http.createServer((_request, response) => {
        response.writeHead(404);
        response.end();
      }),
    );

    await expect(tailCdp(`ws://127.0.0.1:${port}/devtools/browser/x`)).rejects.toMatchObject({
      code: "cdp_unreachable",
      message: expect.stringContaining("404"),
    });
  });

  it("resolves when a connected endpoint closes the stream", async () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const server = http.createServer();
    const wss = new WebSocketServer({ server });
    wss.on("connection", (socket) => socket.close());
    const port = await listen(server);

    await expect(tailCdp(`ws://127.0.0.1:${port}/devtools/browser/x`)).resolves.toBeUndefined();
    wss.close();
  });

  it("does not leave signal listeners behind", async () => {
    const before = process.listenerCount("SIGINT");
    const port = await closedPort();

    await tailCdp(`ws://127.0.0.1:${port}/devtools/browser/x`).catch(() => undefined);

    expect(process.listenerCount("SIGINT")).toBe(before);
  });
});
