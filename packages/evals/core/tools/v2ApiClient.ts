export const DEFAULT_V2_API_BASE_URL = "http://localhost:8788";
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000;

export type V2ApiFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface V2ApiClientConfig {
  baseUrl: string;
  browserbaseSessionId: string;
  apiKey?: string;
  browserbaseApiKey?: string;
  requestTimeoutMs?: number;
  fetch?: V2ApiFetch;
}

export interface V2ApiResponse {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
}

export type V2ApiPageRoute = "get_page" | "click" | "fill" | "select" | "goto" | "wait" | "cdp";

const PAGE_ROUTE_METHOD: Record<V2ApiPageRoute, "GET" | "POST"> = {
  get_page: "GET",
  click: "POST",
  fill: "POST",
  select: "POST",
  goto: "POST",
  wait: "POST",
  cdp: "POST",
};

const REATTACH_CODES = new Set(["session_not_found", "session_expired"]);

export function attachedV2SessionId(browserbaseSessionId: string): string {
  return `ses_bb_${browserbaseSessionId}`;
}

export function v2ApiErrorCode(response: V2ApiResponse): string | undefined {
  const error = response.body.error;
  if (!error || typeof error !== "object") return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function v2ApiErrorPageIds(response: V2ApiResponse): string[] | undefined {
  const error = response.body.error;
  if (!error || typeof error !== "object") return undefined;
  const pageIds = (error as { page_ids?: unknown }).page_ids;
  return Array.isArray(pageIds) && pageIds.every((id) => typeof id === "string")
    ? pageIds
    : undefined;
}

/** HTTP client for one v2-api session attached to a runner-owned Browserbase session. */
export class V2ApiClient {
  readonly baseUrl: string;
  readonly sessionId: string;

  constructor(private readonly config: V2ApiClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, "");
    this.sessionId = attachedV2SessionId(config.browserbaseSessionId);
  }

  attach(): Promise<V2ApiResponse> {
    return this.send("POST", "/v2/sessions", {
      browserbase_session_id: this.config.browserbaseSessionId,
    });
  }

  detach(): Promise<V2ApiResponse> {
    return this.send("DELETE", this.sessionPath(""));
  }

  /**
   * Calls a page route, passing `page_id` when given. A v2-api process that restarted or evicted
   * the session answers 404/410; attaching is idempotent, so reattach and retry once.
   */
  async page(
    route: V2ApiPageRoute,
    params: Record<string, unknown> & { page_id?: string },
  ): Promise<V2ApiResponse> {
    const first = await this.sendPageRoute(route, params);
    const code = v2ApiErrorCode(first);
    if (first.ok || !code || !REATTACH_CODES.has(code)) return first;
    const attached = await this.attach();
    if (!attached.ok) return attached;
    return this.sendPageRoute(route, params);
  }

  private sendPageRoute(
    route: V2ApiPageRoute,
    params: Record<string, unknown>,
  ): Promise<V2ApiResponse> {
    const defined = Object.fromEntries(
      Object.entries(params).filter(([, value]) => value !== undefined),
    );
    const suffix = route === "get_page" ? "/page" : `/${route}`;
    if (PAGE_ROUTE_METHOD[route] === "GET") {
      const query = new URLSearchParams(
        Object.entries(defined).map(([key, value]) => [
          key,
          typeof value === "string" ? value : JSON.stringify(value),
        ]),
      ).toString();
      return this.send("GET", `${this.sessionPath(suffix)}${query ? `?${query}` : ""}`);
    }
    return this.send("POST", this.sessionPath(suffix), defined);
  }

  private sessionPath(suffix: string): string {
    return `/v2/sessions/${encodeURIComponent(this.sessionId)}${suffix}`;
  }

  private async send(
    method: "GET" | "POST" | "DELETE",
    path: string,
    body?: Record<string, unknown>,
  ): Promise<V2ApiResponse> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (body) headers["content-type"] = "application/json";
    if (this.config.apiKey) headers.authorization = `Bearer ${this.config.apiKey}`;
    if (this.config.browserbaseApiKey) headers["x-bb-api-key"] = this.config.browserbaseApiKey;

    const response = await (this.config.fetch ?? fetch)(`${this.baseUrl}${path}`, {
      method,
      headers,
      ...(body && { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let parsed: Record<string, unknown>;
    try {
      const json: unknown = text ? JSON.parse(text) : {};
      parsed =
        json && typeof json === "object" && !Array.isArray(json)
          ? (json as Record<string, unknown>)
          : { value: json };
    } catch {
      parsed = { error: { code: "invalid_response", message: text.slice(0, 500) } };
    }
    return { ok: response.ok, status: response.status, body: parsed };
  }
}
