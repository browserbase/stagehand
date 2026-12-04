import { createHash } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { Duplex } from "node:stream";
import { describe, expect, it } from "vitest";
import { CdpConnection, resolveWebSocketEndpoint } from "../../core/tools/cdp_code.js";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

async function listenLocal(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind local test HTTP server");
  }
  return `127.0.0.1:${addr.port}`;
}

describe("cdp_code endpoint discovery and connection headers", () => {
  it("forwards configured authentication headers to /json/version HTTP discovery", async () => {
    const seenDiscoveryHeaders: IncomingHttpHeaders[] = [];

    const server = createServer((req, res) => {
      seenDiscoveryHeaders.push(req.headers);
      if (req.url !== "/json/version") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.headers.authorization !== "Bearer secret") {
        res.writeHead(401, { "Content-Type": "text/plain" });
        res.end("Unauthorized");
        return;
      }
      const host = req.headers.host ?? "127.0.0.1";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://${host}/devtools/browser/test` }));
    });

    const endpoint = await listenLocal(server);

    try {
      await expect(
        resolveWebSocketEndpoint({
          kind: "http",
          url: `http://${endpoint}/`,
        }),
      ).rejects.toThrow(`Failed to resolve CDP websocket URL from http://${endpoint}: 401`);

      const wsUrl = await resolveWebSocketEndpoint({
        kind: "http",
        url: `http://${endpoint}/`,
        headers: {
          Authorization: "Bearer secret",
          "X-Custom-Auth": "token-123",
        },
      });

      expect(wsUrl).toBe(`ws://${endpoint}/devtools/browser/test`);
      expect(seenDiscoveryHeaders).toHaveLength(2);
      expect(seenDiscoveryHeaders[0]?.authorization).toBeUndefined();
      expect(seenDiscoveryHeaders[1]?.authorization).toBe("Bearer secret");
      expect(seenDiscoveryHeaders[1]?.["x-custom-auth"]).toBe("token-123");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("threads headers through both HTTP discovery and WebSocket handshake in CdpConnection.connect", async () => {
    let discoveryAuth: string | undefined;
    let wsUpgradeAuth: string | undefined;
    const upgradedSockets = new Set<Duplex>();

    const server = createServer((req, res) => {
      discoveryAuth = req.headers.authorization;
      if (req.url !== "/json/version" || discoveryAuth !== "Bearer e2e-secret") {
        res.writeHead(401);
        res.end();
        return;
      }
      const host = req.headers.host ?? "127.0.0.1";
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ webSocketDebuggerUrl: `ws://${host}/devtools/browser/e2e` }));
    });

    server.on("upgrade", (req, socket) => {
      upgradedSockets.add(socket);
      socket.once("close", () => upgradedSockets.delete(socket));
      socket.on("data", () => {
        socket.destroy();
      });

      wsUpgradeAuth = req.headers.authorization;
      const wsKey = req.headers["sec-websocket-key"];
      if (wsUpgradeAuth !== "Bearer e2e-secret" || typeof wsKey !== "string") {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      const accept = createHash("sha1")
        .update(wsKey + WS_MAGIC_GUID)
        .digest("base64");
      socket.write(
        [
          "HTTP/1.1 101 Switching Protocols",
          "Upgrade: websocket",
          "Connection: Upgrade",
          `Sec-WebSocket-Accept: ${accept}`,
          "\r\n",
        ].join("\r\n"),
      );
    });

    const endpoint = await listenLocal(server);

    try {
      const conn = await CdpConnection.connect({
        kind: "http",
        url: `http://${endpoint}`,
        headers: { Authorization: "Bearer e2e-secret" },
      });
      await conn.close();

      expect(discoveryAuth).toBe("Bearer e2e-secret");
      expect(wsUpgradeAuth).toBe("Bearer e2e-secret");
    } finally {
      for (const sock of upgradedSockets) {
        sock.destroy();
      }
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  it("returns ws endpoints directly without issuing HTTP discovery requests", async () => {
    const wsUrl = await resolveWebSocketEndpoint({
      kind: "ws",
      url: "ws://127.0.0.1:9222/devtools/browser/direct",
      headers: { Authorization: "Bearer ignored-for-resolution" },
    });
    expect(wsUrl).toBe("ws://127.0.0.1:9222/devtools/browser/direct");
  });
});
