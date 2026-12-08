import { createHash, randomBytes } from "node:crypto";
import { posix, win32 } from "node:path";
import { z } from "zod";
import {
  createOpencodeV2Transport,
  OpencodeTransportError,
} from "@omniroute/open-sse/services/opencodeV2Transport";
import {
  CloudAgentBase,
  type AgentCredentials,
  type CreateTaskParams,
  type GetStatusResult,
} from "../baseAgent";
import type { CloudAgentActivity, CloudAgentTask, OpencodePromptBinding } from "../types";

export const OPENCODE_TASK_PROVIDER = "opencode-v2";

export class OpencodeTaskError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

const unavailable = () => new OpencodeTaskError(503, "OpenCode agent tasks are not configured");
const upstreamFailure = () => new OpencodeTaskError(502, "OpenCode agent request failed");

export function getOpencodeTaskCredentials(): AgentCredentials | null {
  const apiKey = process.env.OMNIROUTE_OPENCODE_AGENT_PASSWORD;
  if (process.env.OMNIROUTE_OPENCODE_AGENT_ENABLED !== "true" || !apiKey?.trim()) return null;
  return { apiKey };
}

function getConfig(credentials: AgentCredentials) {
  const baseUrl = process.env.OMNIROUTE_OPENCODE_AGENT_BASE_URL;
  const directory = process.env.OMNIROUTE_OPENCODE_AGENT_DIRECTORY;
  const repoName = process.env.OMNIROUTE_OPENCODE_AGENT_REPO_NAME?.trim();
  const repoUrl = process.env.OMNIROUTE_OPENCODE_AGENT_REPO_URL?.trim();
  const agent = process.env.OMNIROUTE_OPENCODE_AGENT_NAME?.trim();
  const configuredCredentials = getOpencodeTaskCredentials();

  // The path refers to the server's filesystem. Accept absolute POSIX or Windows paths.
  // Relative paths would let the server process choose the repository.
  if (
    !configuredCredentials ||
    credentials.apiKey !== configuredCredentials.apiKey ||
    !baseUrl ||
    !directory ||
    (!posix.isAbsolute(directory) && !win32.isAbsolute(directory)) ||
    !repoName ||
    !repoUrl ||
    !agent
  ) {
    throw unavailable();
  }

  let transport: ReturnType<typeof createOpencodeV2Transport>;
  try {
    const repo = new URL(repoUrl);
    if (!["https:", "http:"].includes(repo.protocol) || repo.username || repo.password) {
      throw unavailable();
    }
    transport = createOpencodeV2Transport(baseUrl, configuredCredentials.apiKey);
  } catch {
    throw unavailable();
  }

  const binding = createHash("sha256")
    .update(JSON.stringify([transport.baseUrl, directory, repoName, repoUrl, agent]))
    .digest("hex");
  return { transport, directory, repoName, repoUrl, agent, binding };
}

type Config = ReturnType<typeof getConfig>;

// OpenCode v2 documents the ^ses prefix. Only the unreserved URI characters are
// admitted in a session path segment. Separators and escaped path syntax are excluded.
const SessionId = z.string().regex(/^ses[A-Za-z0-9._~-]*$/);
const PromptId = z.string().startsWith("msg_");
const SessionResponse = z.object({
  data: z.object({
    id: SessionId,
    agent: z.string(),
    location: z.object({ directory: z.string() }),
  }),
});
const PromptResponse = z.object({ data: z.object({ id: PromptId, sessionID: SessionId }) });
const ActiveResponse = z.object({
  data: z.record(z.string(), z.object({ type: z.literal("running") })),
});
const MessageResponse = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      type: z.string(),
      time: z.object({ created: z.number() }),
      outcome: z.enum(["succeeded", "failed", "interrupted"]).optional(),
      text: z.string().optional(),
      content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
    })
  ),
});
const AgentResponse = z.object({
  location: z.object({ directory: z.string() }),
  data: z.array(
    z.object({ id: z.string(), mode: z.enum(["all", "primary", "subagent"]), hidden: z.boolean() })
  ),
});
const InterruptResponse = z.object({ interrupted: z.boolean() });
const Binding = z.object({
  binding: z.string(),
  promptId: PromptId,
  pendingHash: z.string().optional(),
});

async function request<T>(
  config: Config,
  path: string,
  schema: z.ZodType<T>,
  options?: Parameters<Config["transport"]["request"]>[1]
): Promise<T> {
  try {
    return schema.parse(await config.transport.request(path, { timeoutMs: 8000, ...options }));
  } catch {
    // The upstream may include its filesystem, credentials, or model error details.
    throw upstreamFailure();
  }
}

function sessionPath(id: string): string {
  if (!SessionId.safeParse(id).success) throw upstreamFailure();
  return `/api/session/${id}`;
}

function checkSession(
  config: Config,
  session: z.infer<typeof SessionResponse>["data"],
  id: string
): void {
  if (
    session.id !== id ||
    session.location.directory !== config.directory ||
    session.agent !== config.agent
  ) {
    throw new OpencodeTaskError(409, "OpenCode session does not match the configured workspace");
  }
}

async function checkAgent(config: Config): Promise<void> {
  const query = new URLSearchParams({ "location[directory]": config.directory });
  const { data, location } = await request(config, `/api/agent?${query}`, AgentResponse, {
    timeoutMs: 4500,
  });
  if (
    location.directory !== config.directory ||
    !data.some(({ id, mode, hidden }) => id === config.agent && !hidden && mode !== "subagent")
  ) {
    throw new OpencodeTaskError(
      503,
      "The configured OpenCode workspace or primary agent is unavailable"
    );
  }
}

function bindSession(id: string, credentials: AgentCredentials, context: unknown) {
  const config = getConfig(credentials);
  const bound = Binding.safeParse(context);
  if (!bound.success || bound.data.binding !== config.binding) {
    throw new OpencodeTaskError(409, "OpenCode task does not match the current configuration");
  }
  return { config, path: sessionPath(id), ...bound.data };
}

async function sessionExists(config: Config, path: string, id: string): Promise<boolean> {
  let session: z.infer<typeof SessionResponse>;
  try {
    session = SessionResponse.parse(await config.transport.request(path, { timeoutMs: 8000 }));
  } catch (error) {
    if (error instanceof OpencodeTransportError && error.status === 404) return false;
    throw upstreamFailure();
  }
  checkSession(config, session.data, id);
  return true;
}

async function openBoundSession(id: string, credentials: AgentCredentials, context: unknown) {
  const bound = bindSession(id, credentials, context);
  if (!(await sessionExists(bound.config, bound.path, id))) throw upstreamFailure();
  return bound;
}

async function confirmStopped(config: Config, id: string): Promise<void> {
  const { data: active } = await request(config, "/api/session/active", ActiveResponse);
  if (Object.hasOwn(active, id)) {
    throw new OpencodeTaskError(409, "OpenCode still reports this execution as active");
  }
}

async function sendPrompt(
  config: Config,
  id: string,
  promptId: string,
  text: string
): Promise<void> {
  const { data } = await request(config, `${sessionPath(id)}/prompt`, PromptResponse, {
    method: "POST",
    body: { id: promptId, text },
  });
  if (data.sessionID !== id || data.id !== promptId) throw upstreamFailure();
}

function validPrompt(prompt: string) {
  if (prompt.length > 10000 || !prompt.trim()) {
    throw new OpencodeTaskError(400, "OpenCode tasks require 1 to 10000 characters of prompt text");
  }
}

export function hashOpencodePrompt(prompt: string): string {
  validPrompt(prompt);
  return createHash("sha256").update(JSON.stringify(prompt)).digest("hex");
}

export function reserveOpencodePrompt(binding: string, prompt: string): OpencodePromptBinding {
  return {
    binding,
    promptId: `msg_${randomBytes(16).toString("hex")}`,
    pendingHash: hashOpencodePrompt(prompt),
  };
}

function projectMessages(messages: z.infer<typeof MessageResponse>["data"]): CloudAgentActivity[] {
  return messages.flatMap((message): CloudAgentActivity[] => {
    if (message.type !== "user" && message.type !== "assistant") return [];
    const content =
      message.type === "user"
        ? message.text
        : message.content
            ?.filter((part) => part.type === "text")
            .map((part) => part.text)
            .join("\n");
    const timestamp = new Date(message.time.created);
    if (!content || !Number.isFinite(timestamp.getTime())) return [];
    return [{ id: message.id, type: "message", content, timestamp: timestamp.toISOString() }];
  });
}

export class OpencodeV2Agent extends CloudAgentBase {
  readonly providerId = OPENCODE_TASK_PROVIDER;
  get baseUrl() {
    return process.env.OMNIROUTE_OPENCODE_AGENT_BASE_URL ?? "";
  }

  async createTask(
    params: CreateTaskParams,
    credentials: AgentCredentials
  ): Promise<CloudAgentTask> {
    const config = getConfig(credentials);
    validPrompt(params.prompt);
    // These are exact operator-configured repository labels, not references to clone or resolve.
    // Branch changes, environment overrides, plan approvals and PR automation are unsupported.
    if (
      params.source.repoName !== config.repoName ||
      params.source.repoUrl !== config.repoUrl ||
      params.source.branch !== undefined ||
      Object.keys(params.options).length > 0
    ) {
      throw new OpencodeTaskError(
        400,
        "OpenCode tasks require the configured repository and no task options"
      );
    }
    await checkAgent(config);
    const { data } = await request(config, "/api/session", SessionResponse, {
      method: "POST",
      body: {
        title: config.repoName,
        agent: config.agent,
        location: { directory: config.directory },
      },
    });
    checkSession(config, data, data.id);
    // The caller records the session and the client-assigned prompt ID before
    // it submits any work. A lost admission response can be retried with that ID.
    const opencode = reserveOpencodePrompt(config.binding, params.prompt);
    const now = new Date().toISOString();
    return {
      id: this.generateTaskId(),
      providerId: this.providerId,
      externalId: data.id,
      status: "running",
      prompt: params.prompt,
      source: { repoName: config.repoName, repoUrl: config.repoUrl },
      options: {},
      opencode,
      activities: [],
      createdAt: now,
      updatedAt: now,
    };
  }

  async getStatus(
    id: string,
    credentials: AgentCredentials,
    context?: unknown
  ): Promise<GetStatusResult> {
    const { config, path, promptId } = await openBoundSession(id, credentials, context);
    const { data: messages } = await request(
      config,
      `${path}/message?order=desc&limit=50`,
      MessageResponse
    );
    const { data: active } = await request(config, "/api/session/active", ActiveResponse);
    const activities = projectMessages(messages).reverse();
    const idleIndex = messages.findIndex((message) => message.type === "idle");
    const idle = messages[idleIndex];
    const userIndex = messages.findIndex((message) => message.type === "user");
    let settled = !!idle && userIndex > idleIndex && messages[userIndex]?.id === promptId;
    if (idle && userIndex < 0 && !Object.hasOwn(active, id)) {
      // A long conversation can push the admitted prompt out of the visible page.
      const {
        data: [latestUser],
      } = await request(config, `${path}/message?order=desc&limit=1&type=user`, MessageResponse);
      settled = latestUser?.id === promptId && latestUser.time.created < idle.time.created;
    }
    if (Object.hasOwn(active, id) || !settled) return { status: "running", activities };
    if (idle.outcome === "succeeded") {
      const replies = messages
        .slice(0, userIndex < 0 ? messages.length : userIndex)
        .filter((message) => message.type === "assistant");
      const [lastReply] = projectMessages(replies);
      return {
        status: "completed",
        activities,
        result: lastReply && { summary: lastReply.content },
      };
    }
    if (idle.outcome === "interrupted") return { status: "cancelled", activities };
    return { status: "failed", activities, error: "OpenCode could not complete the task" };
  }

  async cancelTask(id: string, credentials: AgentCredentials, context?: unknown): Promise<void> {
    const { config, path, pendingHash } = bindSession(id, credentials, context);
    if (!(await sessionExists(config, path, id))) {
      // Recover a cancellation if OpenCode deleted the session but the caller
      // lost the acknowledgment or could not commit the local transition.
      if (!pendingHash) throw upstreamFailure();
      return confirmStopped(config, id);
    }

    const { interrupted } = await request(
      config,
      `${path}/interrupt?resume=false`,
      InterruptResponse,
      { method: "POST" }
    );
    if (!interrupted && !pendingHash)
      throw new OpencodeTaskError(409, "OpenCode did not interrupt an active execution");
    await confirmStopped(config, id);
    if (pendingHash) {
      // Retire the verified session to fence off a prompt that may still be
      // in transit or queued. A cancelled session cannot accept a late retry.
      try {
        await config.transport.request(path, { method: "DELETE", timeoutMs: 8000 });
      } catch (error) {
        if (!(error instanceof OpencodeTransportError && error.status === 404)) {
          throw upstreamFailure();
        }
      }
      if (await sessionExists(config, path, id)) throw upstreamFailure();
      await confirmStopped(config, id);
    }
  }

  async approvePlan(): Promise<void> {
    throw new OpencodeTaskError(400, "OpenCode task approval is managed in OpenCode");
  }

  async sendMessage(
    id: string,
    message: string,
    credentials: AgentCredentials,
    context?: unknown
  ): Promise<CloudAgentActivity> {
    validPrompt(message);
    const { config, promptId } = await openBoundSession(id, credentials, context);
    await sendPrompt(config, id, promptId, message);
    return { id: promptId, type: "message", content: message, timestamp: new Date().toISOString() };
  }

  async listSources(credentials: AgentCredentials): Promise<{ name: string; url: string }[]> {
    const config = getConfig(credentials);
    await checkAgent(config);
    return [{ name: config.repoName, url: config.repoUrl }];
  }
}

export const opencodeV2Agent = new OpencodeV2Agent();
