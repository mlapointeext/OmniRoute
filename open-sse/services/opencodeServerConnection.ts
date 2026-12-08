import { getOriginalFetch } from "../utils/proxyFetch.ts";
import { probeOpencodeServerHealth, resolveOpencodeServerUrl } from "./opencodeServerEndpoint.ts";
import { readOpencodeServerSettings } from "./opencodeServerSettings.ts";
import { parseCatalog, type CatalogPayload } from "./opencodeServerWire.ts";
import { createOpencodeV2Transport, OpencodeTransportError } from "./opencodeV2Transport.ts";

const DEFAULT_TIMEOUT_MS = 180_000;
const CATALOG_TTL_MS = 60_000;

export type V2Transport = ReturnType<typeof createOpencodeV2Transport>;

export type ServerConnection = {
  baseUrl: string;
  v2?: V2Transport;
};

export function requestTimeoutMs(): number {
  const parsed = Number(process.env.OPENCODE_SERVER_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

/** No opencode server answers on the configured URL; surfaced to the client as a 503. */
export class OpencodeServerUnavailableError extends Error {
  readonly status = 503;
  constructor(url: string) {
    super(
      `opencode server not running on ${url}: start it from the dashboard (Providers > Services > OpenCode) or run \`opencode serve\``
    );
    this.name = "OpencodeServerUnavailableError";
  }
}

/** Probe the configured server first. Bind transport for the lifetime of the request. */
export async function requireOpencodeServer(): Promise<ServerConnection> {
  const password = process.env.OMNIROUTE_OPENCODE_PROVIDER_PASSWORD;
  // A stored dashboard URL is editable. An operator-provided password is only
  // sent to the operator's environment URL or the default loopback endpoint.
  const settings = password ? {} : await readOpencodeServerSettings();
  const baseUrl = resolveOpencodeServerUrl(settings);
  const v2 = createOpencodeV2Transport(baseUrl, password);
  try {
    const info = await v2.request<{ version?: string }>("/api/info", { timeoutMs: 1500 });
    if (typeof info?.version === "string" && /^2\./.test(info.version)) {
      return { baseUrl, v2 };
    }
  } catch (error) {
    // A v1 server has no JSON info route. An authenticated v2 endpoint has
    // explicitly rejected the connection; credentials never fall back to v1.
    if (error instanceof OpencodeTransportError && error.status === 401) throw error;
  }
  if (!password) {
    const health = await probeOpencodeServerHealth(baseUrl);
    if (health?.healthy && health.apiMajor === 1) return { baseUrl };
  }
  throw new OpencodeServerUnavailableError(baseUrl);
}

type ServerJsonOptions = {
  method?: string;
  body?: unknown;
  signal?: AbortSignal | null;
  timeoutMs?: number;
};

export async function serverJson<T>(
  baseUrl: string,
  path: string,
  options: ServerJsonOptions = {}
): Promise<T> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? requestTimeoutMs());
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await getOriginalFetch()(baseUrl + path, {
    redirect: "error",
    method: options.method || "GET",
    headers: { "content-type": "application/json" },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal,
  });
  const text = await response.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    // The upstream body is deliberately NOT echoed: it can carry server paths,
    // stack frames or credentials of the local opencode install, and this text
    // ends up in client-visible HTTP / SSE errors (Hard Rule 12).
    const error = new Error(`[opencode-server] ${path} -> ${response.status}`) as Error & {
      status?: number;
    };
    error.status = response.status;
    throw error;
  }
  return parsed as T;
}

export type Catalog = ReturnType<typeof parseCatalog>;
let v1Catalog: { baseUrl: string; at: number; models: Catalog } | undefined;

export async function loadV1Catalog(baseUrl: string): Promise<Catalog> {
  if (v1Catalog?.baseUrl === baseUrl && Date.now() - v1Catalog.at < CATALOG_TTL_MS) {
    return v1Catalog.models;
  }
  const models = parseCatalog(await serverJson<CatalogPayload>(baseUrl, "/config/providers"));
  v1Catalog = { baseUrl, at: Date.now(), models };
  return models;
}

type V2Model = {
  id: string;
  providerID: string;
  name?: string;
  enabled?: boolean;
  status?: string;
};

export async function listV2Models(
  client: V2Transport,
  signal?: AbortSignal | null
): Promise<V2Model[]> {
  const result = await client.request<{ data?: V2Model[] }>("/api/model", {
    signal,
    timeoutMs: 5000,
  });
  if (!Array.isArray(result?.data)) {
    throw new OpencodeTransportError(502, "OpenCode API returned an invalid model catalog");
  }
  return result.data.filter(
    (model) =>
      typeof model?.id === "string" &&
      model.id.length > 0 &&
      typeof model.providerID === "string" &&
      model.providerID.length > 0 &&
      model.enabled !== false &&
      (!model.status || model.status === "active")
  );
}

export async function discoverOpencodeServerModels(signal?: AbortSignal): Promise<
  Array<{
    id: string;
    name: string;
  }>
> {
  const { baseUrl, v2 } = await requireOpencodeServer();
  if (v2) {
    return (await listV2Models(v2, signal)).map((model) => ({
      id: `${model.providerID}/${model.id}`,
      name: model.name || model.id,
    }));
  }
  return [...(await loadV1Catalog(baseUrl)).byModel.values()].map(({ modelID, name }) => ({
    id: modelID,
    name,
  }));
}
