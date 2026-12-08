import {
  listV2Models,
  loadV1Catalog,
  OpencodeServerUnavailableError,
  requestTimeoutMs,
  requireOpencodeServer,
  serverJson,
  type Catalog,
  type ServerConnection,
  type V2Transport,
} from "../services/opencodeServerConnection.ts";
import { BaseExecutor, type ExecuteInput } from "./base.ts";
import { PROVIDERS } from "../config/constants.ts";
import { OpencodeTransportError } from "../services/opencodeV2Transport.ts";
import { buildErrorBody } from "../utils/error.ts";
import { markNoReplayDispatch, markNoReplayResponse } from "../utils/noReplayResponse.ts";
import {
  OpencodeEventBus,
  type OpencodeMessageInfo,
  type OpencodePart,
} from "../services/opencodeServerEventBus.ts";
import { resolveOpencodeServerUrl } from "../services/opencodeServerEndpoint.ts";
import { clearOpencodeServerSettingsCache } from "../services/opencodeServerSettings.ts";
import {
  OpencodeTurnCollector,
  buildChatCompletion,
  buildParts,
  buildResponsesPayload,
  buildTurns,
  createSseSink,
  createStreamFrames,
  detectWireFormat,
  finalStreamFrames,
  hasUnsupportedV2Input,
  newId,
  normalizeTools,
  parseToolEnvelope,
  toolInstruction,
  turnResultFromParts,
  type NormalizedTools,
  type OpencodeServerModel,
  type StreamFrames,
  type TurnResult,
  type TurnSinks,
  type WireFormat,
} from "../services/opencodeServerWire.ts";

// OpenCode serve exposes its own protocol. The V1 path uses an ephemeral
// session, while V2 uses stateless text generation and can authenticate to a
// configured remote server. OpenCode owns its model provider credentials.
// The separate workspace task API owns persistent sessions and agent tools.
//
// The V1 API has no /v1/chat/completions or /v1/models. Probing either path
// returns the web SPA with HTTP 200, so version detection checks the response
// contract before sending a prompt.
// Two opencode-server behaviours this depends on, both verified against 1.19.2:
//   - `system` accepts a plain string and REPLACES the agent system prompt, and
//     `tools: {}` disables the agent toolset. Without both, every request carries
//     ~6.8k tokens of opencode agent prompt; with them the overhead drops to ~18.
//   - `POST /session/:id/prompt_async` (204) plus `GET /event` gives real token
//     streaming via `message.part.delta` events, terminated by `session.idle`.
//
// The executor never starts the server. Spawning a process from the request path
// would make every inference route a process-spawn surface (Hard Rules #15/#17,
// check:route-guard-membership), so `opencode serve` is started by the operator:
// from the dashboard (Providers -> Services -> OpenCode, backed by the local-only
// /api/services/opencode-server/* routes and services/opencodeServerLauncher.ts)
// or by running `opencode serve` themselves. A request that finds no server gets
// a clear 503 instead.

// Upper bound on waiting for the shared /event stream before a streamed turn starts.
const EVENT_READY_TIMEOUT_MS = 5_000;

// Settings come from the dashboard (Providers → local → opencode server) and
// win over the defaults; applyRuntimeSettings() pushes them into
// services/opencodeServerSettings.ts at boot and on every settings save.
export { clearOpencodeServerSettingsCache };

function errorResponse(status: number, message: string): Response {
  return new Response(JSON.stringify(buildErrorBody(status, message)), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

/**
 * A turn that failed upstream (an `error` on the assistant message, or a
 * `session.error` event) and produced no answer is an error, never an empty
 * successful completion; the status lets combo routing fall back. Only the error
 * name is reported, never opencode's message text (Hard Rule 12).
 */
function failedTurn(result: TurnResult): (Error & { status: number }) | null {
  if (!result.error || result.text.trim()) return null;
  return Object.assign(new Error(`[opencode-server] turn failed (${result.error.name})`), {
    status: result.error.status,
  });
}

function resolveModel(catalog: Catalog, model: string): OpencodeServerModel {
  const requested = String(model || "").trim();
  if (!requested) throw new Error("[opencode-server] missing model");
  const bare = requested.includes("/")
    ? requested.slice(requested.lastIndexOf("/") + 1)
    : requested;
  return (
    catalog.byModel.get(bare) ||
    catalog.byModel.get(requested) || {
      providerID: catalog.defaultProvider,
      modelID: bare,
      name: bare,
      isFree: true,
      contextLength: 0,
      outputLimit: 0,
      toolCalling: false,
      reasoning: false,
      image: false,
      synthetic: true,
    }
  );
}

let sharedEventBus: { baseUrl: string; bus: OpencodeEventBus } | undefined;

function eventBusFor(baseUrl: string): OpencodeEventBus {
  if (sharedEventBus?.baseUrl === baseUrl) return sharedEventBus.bus;
  const bus = new OpencodeEventBus(() => baseUrl);
  sharedEventBus = { baseUrl, bus };
  return bus;
}

export function closeOpencodeServerEventBus(): void {
  sharedEventBus?.bus.close();
  sharedEventBus = undefined;
}

async function createSession(baseUrl: string, title: string): Promise<string> {
  const session = await serverJson<{ id?: string }>(baseUrl, "/session", {
    method: "POST",
    body: { title },
  });
  const id = session?.id;
  if (!id) throw new Error("[opencode-server] session creation returned no id");
  return id;
}

async function destroySession(baseUrl: string, sessionID: string): Promise<void> {
  try {
    await serverJson(baseUrl, `/session/${encodeURIComponent(sessionID)}`, {
      method: "DELETE",
      timeoutMs: 5000,
    });
  } catch {
    /* best effort */
  }
}

async function abortSession(baseUrl: string, sessionID: string): Promise<void> {
  try {
    await serverJson(baseUrl, `/session/${encodeURIComponent(sessionID)}/abort`, {
      method: "POST",
      body: {},
      timeoutMs: 5000,
    });
  } catch {
    /* best effort */
  }
}

type RunOptions = TurnSinks & {
  baseUrl: string;
  sessionID: string;
  payload: Record<string, unknown>;
  signal?: AbortSignal | null;
  wait: boolean;
};

// Blocking turn: one POST that returns the finished { info, parts }.
async function runBlockingTurn({
  baseUrl,
  sessionID,
  payload,
  signal,
}: RunOptions): Promise<TurnResult> {
  const result = await serverJson<{ info?: OpencodeMessageInfo; parts?: OpencodePart[] }>(
    baseUrl,
    `/session/${encodeURIComponent(sessionID)}/message`,
    { method: "POST", body: payload, signal }
  );
  return turnResultFromParts(result?.info, result?.parts);
}

// Streaming turn: prompt_async (204) and follow the shared /event stream until the
// session goes idle, forwarding deltas to the sinks as they arrive.
async function runStreamingTurn({
  baseUrl,
  sessionID,
  payload,
  signal,
  onText,
  onReasoning,
}: RunOptions): Promise<TurnResult> {
  const collector = new OpencodeTurnCollector({ onText, onReasoning });
  const eventBus = eventBusFor(baseUrl);
  let unsubscribe = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejectRun: ((error: Error) => void) | null = null;
  const finished = new Promise<void>((resolve, reject) => {
    rejectRun = reject;
    unsubscribe = eventBus.subscribe(sessionID, (event) => {
      collector.handle(event);
      if (event.type === "session.idle" || event.type === "session.error") resolve();
    });
    timer = setTimeout(
      () => reject(new Error("[opencode-server] streaming timeout")),
      requestTimeoutMs()
    );
    timer.unref?.();
  });

  void finished.catch(() => {});
  const onAbort = () => rejectRun?.(new Error("[opencode-server] request aborted"));
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    // The turn's frames are only seen once /event is live (no replay upstream).
    await eventBus.ready(EVENT_READY_TIMEOUT_MS, signal);
    await serverJson(baseUrl, `/session/${encodeURIComponent(sessionID)}/prompt_async`, {
      method: "POST",
      body: payload,
      signal,
    });
    await finished;
  } catch (error) {
    await abortSession(baseUrl, sessionID);
    throw error;
  } finally {
    clearTimeout(timer);
    unsubscribe();
    signal?.removeEventListener?.("abort", onAbort);
  }
  return collector.result();
}

function runTurn(options: RunOptions): Promise<TurnResult> {
  return options.wait ? runStreamingTurn(options) : runBlockingTurn(options);
}

type StreamArgs = {
  baseUrl: string;
  sessionID: string;
  payload: Record<string, unknown>;
  signal?: AbortSignal | null;
  wireFormat: WireFormat;
  id: string;
  created: number;
  model: string;
  tools: NormalizedTools["tools"];
  toolMode: boolean;
};

// Runs the turn behind an already-returned SSE response. Errors become the same
// sanitized envelope every other route uses, with no raw upstream text (Hard
// Rule 12); the session is always destroyed and the stream always closed.
async function pumpStreamTurn(
  args: StreamArgs,
  frames: StreamFrames,
  sink: ReturnType<typeof createSseSink>
): Promise<void> {
  // With tools the answer may be a tool_calls envelope rather than prose, which
  // is only knowable at the end, so those deltas are buffered.
  const forward =
    (frame: (delta: string) => string) =>
    (delta: string): void => {
      if (!args.toolMode) sink.emit(frame(delta));
    };
  try {
    const result = await runTurn({
      baseUrl: args.baseUrl,
      sessionID: args.sessionID,
      payload: args.payload,
      signal: args.signal,
      onText: forward(frames.text),
      onReasoning: forward(frames.reasoning),
      wait: true,
    });
    const failure = failedTurn(result);
    if (failure) throw failure;
    for (const frame of finalStreamFrames(frames, result, args.tools, args.toolMode)) {
      sink.emit(frame);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sink.emit(frames.error(buildErrorBody(502, message).error));
  } finally {
    await destroySession(args.baseUrl, args.sessionID);
    sink.close();
  }
}

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

type V2Generation = {
  data?: {
    text?: string;
    reasoning?: string;
    tokens?: OpencodeMessageInfo["tokens"];
  };
};

async function executeV2(
  client: V2Transport,
  input: ExecuteInput,
  body: Record<string, unknown>,
  wireFormat: WireFormat,
  stream: boolean
): Promise<Response> {
  if (hasUnsupportedV2Input(body)) {
    return errorResponse(400, "OpenCode v2 text generation accepts text input only");
  }
  let dispatched = false;
  try {
    const enabled = await listV2Models(client, input.signal);
    const requested = input.model.replace(/^(opencode-server|ocs)\//, "");
    const exact = enabled.find((model) => `${model.providerID}/${model.id}` === requested);
    const bare = enabled.filter((model) => model.id === requested);
    if (!exact && bare.length > 1) {
      return errorResponse(400, "Use a provider-qualified OpenCode model ID");
    }
    const target = exact ?? bare[0];
    if (!target) return errorResponse(404, "Unknown OpenCode model");

    const { systemChunks, turns } = buildTurns(body);
    const normalized = normalizeTools(body);
    const system = [...systemChunks, toolInstruction(normalized), String(body.instructions || "")]
      .filter((chunk) => chunk && chunk.trim())
      .join("\n\n");
    const text = buildParts(turns)[0]?.text ?? "";
    const prompt = system ? `[instructions] ${system}\n\n${text}` : text;

    // The V2 one-shot API does not create a session or invoke agent tools. Its
    // response is buffered, so translating to SSE emits one completed text chunk.
    const generate = async (signal?: AbortSignal | null): Promise<TurnResult> => {
      signal?.throwIfAborted();
      dispatched = true;
      markNoReplayDispatch(input.signal);
      const response = await client.request<V2Generation>("/api/experimental/generate/text", {
        method: "POST",
        body: { prompt, model: { providerID: target.providerID, id: target.id } },
        signal,
        timeoutMs: requestTimeoutMs(),
      });
      if (typeof response.data?.text !== "string") {
        throw new OpencodeTransportError(502, "OpenCode API returned no generated text");
      }
      return {
        text: response.data.text,
        reasoning: response.data.reasoning ?? "",
        info: { tokens: response.data.tokens },
      };
    };

    const id = newId("chatcmpl-");
    const created = Math.floor(Date.now() / 1000);
    const model = `opencode-server/${requested}`;
    const toolMode = normalized.tools.length > 0 && normalized.choice !== "none";
    if (!stream) {
      const result = await generate(input.signal);
      const toolCalls = toolMode ? parseToolEnvelope(result.text, normalized.tools) : null;
      const content = toolCalls ? "" : result.text;
      const common = { id, created, model, text: content, toolCalls, info: result.info };
      return markNoReplayResponse(
        jsonResponse(
          wireFormat === "responses"
            ? buildResponsesPayload(common)
            : buildChatCompletion({ ...common, reasoning: result.reasoning })
        )
      );
    }

    const cancel = new AbortController();
    const signal = input.signal ? AbortSignal.any([input.signal, cancel.signal]) : cancel.signal;
    const frames = createStreamFrames(wireFormat, { id, created, model });
    const sink = createSseSink(() => cancel.abort());
    sink.emit(frames.created());
    void generate(signal)
      .then((result) => {
        if (!toolMode) sink.emit(frames.text(result.text));
        if (result.reasoning) sink.emit(frames.reasoning(result.reasoning));
        for (const frame of finalStreamFrames(frames, result, normalized.tools, toolMode)) {
          sink.emit(frame);
        }
      })
      .catch((error: unknown) => {
        const status = error instanceof OpencodeTransportError ? error.status : 502;
        const message =
          error instanceof OpencodeTransportError ? error.message : "OpenCode generation failed";
        // This request settled with an upstream failure. Closing with a terminal
        // event lets stream recovery deliver the failure without repeating it.
        sink.emit(frames.failed(buildErrorBody(status, message).error));
      })
      .finally(() => sink.close());
    // The HTTP generation can incur charges before the first text frame. Its
    // buffered SSE projection must not be treated as a replayable stream.
    return markNoReplayResponse(
      new Response(sink.stream, {
        headers: {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
        },
      })
    );
  } catch (error) {
    if (error instanceof OpencodeTransportError) {
      const response = errorResponse(error.status, error.message);
      return dispatched ? markNoReplayResponse(response) : response;
    }
    if (dispatched) return markNoReplayResponse(errorResponse(502, "OpenCode generation failed"));
    throw error;
  }
}

export class OpencodeServerExecutor extends BaseExecutor {
  constructor() {
    super("opencode-server", PROVIDERS["opencode-server"] || { format: "openai" });
  }

  override buildUrl(): string {
    return `${resolveOpencodeServerUrl({})}/session`;
  }

  /**
   * @executorRecovery native
   * @executorRecoveryReason The body never reaches an OpenAI/Claude/Gemini upstream: it is rebuilt into an opencode session turn (POST /session/:id/message parts), which has no reasoning-effort enum, known-field 400/422 or Gemini thinking-budget surface for the base recovery loop to repair.
   * @executorRecoveryTest tests/unit/opencode-server-executor.test.ts
   */
  override async execute(input: ExecuteInput): Promise<{ response: Response }> {
    const body =
      input.body && typeof input.body === "object" && !Array.isArray(input.body)
        ? (input.body as Record<string, unknown>)
        : {};
    const wantsStream = input.stream === true || body.stream === true;
    const wireFormat = detectWireFormat(body, input.clientHeaders);

    let connection: ServerConnection;
    try {
      connection = await requireOpencodeServer();
    } catch (error) {
      if (
        error instanceof OpencodeServerUnavailableError ||
        error instanceof OpencodeTransportError
      ) {
        return { response: errorResponse(error.status, error.message) };
      }
      throw error;
    }
    if (connection.v2) {
      return { response: await executeV2(connection.v2, input, body, wireFormat, wantsStream) };
    }
    const { baseUrl } = connection;
    const target = resolveModel(await loadV1Catalog(baseUrl), input.model);
    if (target.synthetic) {
      throw Object.assign(
        new Error(
          `[opencode-server] unknown model "${input.model}" (not in ${baseUrl}/config/providers)`
        ),
        { status: 404 }
      );
    }

    const model = `opencode-server/${target.modelID}`;
    const created = Math.floor(Date.now() / 1000);
    const id = newId("chatcmpl-");
    const { systemChunks, turns } = buildTurns(body);
    const normalized = normalizeTools(body);
    const system = [...systemChunks, toolInstruction(normalized), String(body.instructions || "")]
      .filter((chunk) => chunk && chunk.trim())
      .join("\n\n");

    const payload = {
      model: { providerID: target.providerID, modelID: target.modelID },
      system: system || null,
      tools: {},
      parts: buildParts(turns),
    };

    const sessionID = await createSession(baseUrl, model);
    const toolMode = normalized.tools.length > 0 && normalized.choice !== "none";

    if (!wantsStream) {
      try {
        const result = await runTurn({
          baseUrl,
          sessionID,
          payload,
          signal: input.signal,
          wait: false,
        });
        const failure = failedTurn(result);
        if (failure) return { response: errorResponse(failure.status, failure.message) };
        const toolCalls = toolMode ? parseToolEnvelope(result.text, normalized.tools) : null;
        const text = toolCalls ? "" : result.text;
        if (wireFormat === "responses") {
          return {
            response: jsonResponse(
              buildResponsesPayload({ id, created, model, text, toolCalls, info: result.info })
            ),
          };
        }
        return {
          response: jsonResponse(
            buildChatCompletion({
              id,
              created,
              model,
              text,
              reasoning: result.reasoning,
              toolCalls,
              info: result.info,
            })
          ),
        };
      } finally {
        await destroySession(baseUrl, sessionID);
      }
    }

    return this.streamResponse({
      baseUrl,
      sessionID,
      payload,
      signal: input.signal,
      wireFormat,
      id,
      created,
      model,
      tools: normalized.tools,
      toolMode,
    });
  }

  private streamResponse(args: StreamArgs): { response: Response } {
    const frames = createStreamFrames(args.wireFormat, args);
    const sink = createSseSink();
    const response = new Response(sink.stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
    sink.emit(frames.created());
    void pumpStreamTurn(args, frames, sink);
    return { response };
  }
}
