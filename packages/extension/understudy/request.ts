import type { Protocol } from "devtools-protocol";
import type { RequestDescriptor } from "@browserbasehq/stagehand-protocol/types";

function normaliseHeaders(headers: Protocol.Network.Headers | undefined): Record<string, string> {
  const normalised: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    if (value === undefined || value === null) continue;
    const lower = name.toLowerCase();
    const text = String(value);
    normalised[lower] = lower in normalised ? `${normalised[lower]}, ${text}` : text;
  }
  return normalised;
}

function decodePostDataEntries(entries: Protocol.Network.PostDataEntry[] | undefined) {
  const chunks = (entries ?? []).flatMap((entry) => (entry.bytes ? [entry.bytes] : []));
  if (!chunks.length) return null;
  try {
    const binary = chunks.map((chunk) => globalThis.atob(chunk)).join("");
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

function resourceType(type: Protocol.Network.ResourceType | undefined): string {
  return type ? type.toLowerCase() : "other";
}

export function requestDescriptorFromEvent(
  event: Protocol.Network.RequestWillBeSentEvent,
): RequestDescriptor {
  const { request } = event;
  return {
    url: request.url + (request.urlFragment ?? ""),
    method: request.method,
    headers: normaliseHeaders(request.headers),
    postData: request.postData ?? decodePostDataEntries(request.postDataEntries),
    resourceType: resourceType(event.type),
    isNavigationRequest: event.type === "Document" && event.requestId === event.loaderId,
    frameId: event.frameId || null,
  };
}

// Used only when the matching requestWillBeSent was never observed, so the
// method and body are unknown.
export function requestDescriptorFromResponse(
  event: Protocol.Network.ResponseReceivedEvent,
): RequestDescriptor {
  return {
    url: event.response.url,
    method: "GET",
    headers: normaliseHeaders(event.response.requestHeaders),
    postData: null,
    resourceType: resourceType(event.type),
    isNavigationRequest: event.type === "Document" && event.requestId === event.loaderId,
    frameId: event.frameId || null,
  };
}
