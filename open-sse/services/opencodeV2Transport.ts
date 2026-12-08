import { getOriginalFetch } from "../utils/proxyFetch.ts";
import { isLoopbackHost } from "./opencodeServerSafety.ts";

type RequestOptions = {
  method?: string;
  body?: unknown;
  signal?: AbortSignal | null;
  timeoutMs?: number;
};

export class OpencodeTransportError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
    this.name = "OpencodeTransportError";
  }
}

export function createOpencodeV2Transport(input: string, password?: string) {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new OpencodeTransportError(503, "Invalid OpenCode server URL");
  }
  // Allow an operator's HTTPS reverse-proxy path and unencrypted loopback HTTP.
  // Userinfo, queries, and fragments do not identify supported base URLs.
  const local =
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
    (url.hostname.startsWith("127.") && isLoopbackHost(url.hostname));
  if (
    (url.protocol !== "https:" && !(url.protocol === "http:" && local)) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new OpencodeTransportError(503, "OpenCode needs an HTTPS URL or loopback HTTP");
  }
  const baseUrl = url.toString().replace(/\/+$/, "");
  if (!local && !password) {
    throw new OpencodeTransportError(401, "Remote OpenCode requires a server password");
  }
  const headers: Record<string, string> = { accept: "application/json" };
  if (password) {
    headers.authorization = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  }

  async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const target = new URL(baseUrl + path);
    const expectedPath = url.pathname.replace(/\/+$/, "") + "/api/";
    if (
      !path.startsWith("/api/") ||
      target.origin !== url.origin ||
      !target.pathname.startsWith(expectedPath) ||
      target.hash
    ) {
      throw new OpencodeTransportError(502, "Invalid OpenCode API path");
    }
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 180_000);
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    let response: Response;
    try {
      // A POST may already have reached OpenCode when its response is lost.
      // Bypass the generic proxy client's transport failover and replay.
      response = await getOriginalFetch()(target, {
        method: options.method ?? "GET",
        headers:
          options.body === undefined ? headers : { ...headers, "content-type": "application/json" },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        redirect: "error",
        signal,
      });
    } catch {
      throw new OpencodeTransportError(
        signal.aborted ? 504 : 503,
        "OpenCode request did not complete"
      );
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new OpencodeTransportError(
        response.status,
        response.status === 401
          ? "OpenCode server authentication failed"
          : `OpenCode API returned HTTP ${response.status}`
      );
    }
    if (response.status === 204) return undefined as T;
    if (!/\bjson\b/i.test(response.headers.get("content-type") ?? "")) {
      await response.body?.cancel().catch(() => {});
      throw new OpencodeTransportError(502, "OpenCode API returned a non-JSON response");
    }
    try {
      return (await response.json()) as T;
    } catch {
      throw new OpencodeTransportError(502, "OpenCode API returned invalid JSON");
    }
  }

  return { baseUrl, request };
}
