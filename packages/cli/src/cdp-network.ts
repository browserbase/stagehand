import { promises as fs } from "fs";
import * as path from "path";
import * as os from "os";
import type { Protocol } from "devtools-protocol";
import type { CDPSession } from "./cdp-injected.js";

export interface PendingRequest {
  id: string;
  timestamp: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
  resourceType: string;
}

export function getNetworkDirForSession(session: string): string {
  return path.join(os.tmpdir(), `browse-${session}-network`);
}

/** Sanitize a string for use in a filename */
function sanitizeForFilename(str: string, maxLen: number = 30): string {
  return str
    .replace(/[^a-zA-Z0-9.-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, maxLen);
}

function getRequestDirName(
  counter: number,
  method: string,
  url: string,
): string {
  try {
    const parsed = new URL(url);
    const domain = sanitizeForFilename(parsed.hostname, 30);
    const pathPart = parsed.pathname.split("/").filter(Boolean)[0] || "root";
    const pathSlug = sanitizeForFilename(pathPart, 20);
    return `${String(counter).padStart(3, "0")}-${method}-${domain}-${pathSlug}`;
  } catch {
    return `${String(counter).padStart(3, "0")}-${method}-unknown`;
  }
}

let networkSessionLabel: string | null = null;

export function setNetworkSessionLabel(s: string | null): void {
  networkSessionLabel = s;
}

let networkEnabled = false;
let networkDir: string | null = null;
let networkCounter = 0;
const pendingRequests = new Map<string, PendingRequest>();

export function isNetworkCaptureEnabled(): boolean {
  return networkEnabled;
}

async function writeRequestToFs(request: PendingRequest): Promise<string | null> {
  if (!networkDir) return null;
  const dirName = getRequestDirName(
    networkCounter++,
    request.method,
    request.url,
  );
  const requestDir = path.join(networkDir, dirName);
  try {
    await fs.mkdir(requestDir, { recursive: true });
    await fs.writeFile(
      path.join(requestDir, "request.json"),
      JSON.stringify(
        {
          id: request.id,
          timestamp: request.timestamp,
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: request.body,
          resourceType: request.resourceType,
        },
        null,
        2,
      ),
    );
    return requestDir;
  } catch (err) {
    console.error("Failed to write request:", err);
    return null;
  }
}

async function writeResponseToFs(
  requestDir: string,
  response: {
    id: string;
    status: number;
    statusText: string;
    headers: Record<string, string>;
    mimeType: string;
    body: string | null;
    duration: number;
    error?: string;
  },
): Promise<void> {
  try {
    await fs.writeFile(
      path.join(requestDir, "response.json"),
      JSON.stringify(response, null, 2),
    );
  } catch (err) {
    console.error("Failed to write response:", err);
  }
}

export async function runNetworkCommand(
  command: string,
  cdpSession: CDPSession,
): Promise<unknown> {
  switch (command) {
    case "network_enable": {
      if (networkEnabled && networkDir) {
        return { enabled: true, path: networkDir, alreadyEnabled: true };
      }
      const session = networkSessionLabel || "default";
      networkDir = getNetworkDirForSession(session);
      await fs.mkdir(networkDir, { recursive: true });
      networkCounter = 0;
      pendingRequests.clear();
      await cdpSession.send("Network.enable", {
        maxTotalBufferSize: 10000000,
        maxResourceBufferSize: 5000000,
      });
      const requestStartTimes = new Map<string, number>();
      const requestDirs = new Map<string, string>();
      cdpSession.on(
        "Network.requestWillBeSent",
        async (params: unknown) => {
          const p = params as Protocol.Network.RequestWillBeSentEvent;
          if (!networkEnabled || !networkDir) return;
          const request: PendingRequest = {
            id: p.requestId,
            timestamp: new Date().toISOString(),
            method: p.request.method,
            url: p.request.url,
            headers: p.request.headers || {},
            body: p.request.postData || null,
            resourceType: p.type || "Other",
          };
          pendingRequests.set(p.requestId, request);
          requestStartTimes.set(p.requestId, Date.now());
          const requestDir = await writeRequestToFs(request);
          if (requestDir) requestDirs.set(p.requestId, requestDir);
        },
      );
      cdpSession.on(
        "Network.loadingFinished",
        async (params: unknown) => {
          const lf = params as Protocol.Network.LoadingFinishedEvent;
          if (!networkEnabled) return;
          const requestDir = requestDirs.get(lf.requestId);
          const pending = pendingRequests.get(lf.requestId);
          if (!requestDir || !pending) return;
          const startTime =
            requestStartTimes.get(lf.requestId) || Date.now();
          const duration = Date.now() - startTime;
          let body: string | null = null;
          try {
            const result =
              await cdpSession.send<Protocol.Network.GetResponseBodyResponse>(
                "Network.getResponseBody",
                { requestId: lf.requestId },
              );
            body = result.body || null;
            if (result.base64Encoded && body) {
              body = `[base64] ${body.slice(0, 100)}...`;
            }
          } catch {
            //
          }
          await writeResponseToFs(requestDir, {
            id: lf.requestId,
            status: 0,
            statusText: "",
            headers: {},
            mimeType: "",
            body,
            duration,
          });
          pendingRequests.delete(lf.requestId);
          requestStartTimes.delete(lf.requestId);
          requestDirs.delete(lf.requestId);
        },
      );
      cdpSession.on(
        "Network.loadingFailed",
        async (params: unknown) => {
          const f = params as Protocol.Network.LoadingFailedEvent;
          if (!networkEnabled) return;
          const requestDir = requestDirs.get(f.requestId);
          if (!requestDir) return;
          const startTime =
            requestStartTimes.get(f.requestId) || Date.now();
          const duration = Date.now() - startTime;
          await writeResponseToFs(requestDir, {
            id: f.requestId,
            status: 0,
            statusText: "Failed",
            headers: {},
            mimeType: "",
            body: null,
            duration,
            error: f.errorText || "Unknown error",
          });
          pendingRequests.delete(f.requestId);
          requestStartTimes.delete(f.requestId);
          requestDirs.delete(f.requestId);
        },
      );
      networkEnabled = true;
      return { enabled: true, path: networkDir };
    }
    case "network_disable": {
      if (!networkEnabled) {
        return { enabled: false, alreadyDisabled: true };
      }
      try {
        await cdpSession.send("Network.disable");
      } catch {
        //
      }
      networkEnabled = false;
      return { enabled: false, path: networkDir };
    }
    case "network_path": {
      if (!networkDir) {
        const session = networkSessionLabel || "default";
        return { path: getNetworkDirForSession(session), enabled: false };
      }
      return { path: networkDir, enabled: networkEnabled };
    }
    case "network_clear": {
      if (!networkDir) {
        return { cleared: false, error: "Network capture not enabled" };
      }
      try {
        const entries = await fs.readdir(networkDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            await fs.rm(path.join(networkDir, entry.name), { recursive: true });
          }
        }
        networkCounter = 0;
        pendingRequests.clear();
        return { cleared: true, path: networkDir };
      } catch (err) {
        return {
          cleared: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
    default:
      return undefined;
  }
}
