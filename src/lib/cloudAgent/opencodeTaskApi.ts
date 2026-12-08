import { requireOperatorCredential, resolveOperatorCredential } from "@/lib/api/operatorCredential";
import { validateDashboardCsrfToken } from "@/server/authz/csrf";
import { validateBrowserMutationOrigin } from "@/server/origin/publicOrigin";
import { checkRateLimit } from "@/shared/utils/rateLimiter";
import { getCloudAgentCorsHeaders, serializeCloudAgentTask, withCloudAgentCors } from "./api";
import {
  getOpencodeTaskCredentials,
  hashOpencodePrompt,
  reserveOpencodePrompt,
  OPENCODE_TASK_PROVIDER,
  OpencodeTaskError,
  opencodeV2Agent,
} from "./agents/opencodeV2";
import type { OpencodePromptBinding } from "./types";
import { deleteCloudAgentTask, getCloudAgentTaskById, updateCloudAgentTask } from "./db";

export async function canListOpenCodeTasks(request: Request): Promise<boolean> {
  return Boolean(await resolveOperatorCredential(request, { alwaysRequireAuth: true }));
}

export async function requireOpenCodeTaskOperator(
  request: Request,
  bucket?: "create" | "status" | "message" | "cancel" | "health"
): Promise<Response | null> {
  const verdict = await requireOperatorCredential(request, {
    alwaysRequireAuth: true,
    forbiddenMessage: "OpenCode agent tasks require an operator credential",
  });
  if (verdict.ok === false) return withCloudAgentCors(verdict.response, request);
  if (request.method !== "GET" && request.method !== "HEAD") {
    const origin = validateBrowserMutationOrigin(request);
    if (
      !origin.ok &&
      !(origin.reason === "invalid-origin" && validateDashboardCsrfToken(request))
    ) {
      return json(request, { error: "Invalid request origin" }, 403);
    }
  }
  if (!bucket) return null;
  const rate = await checkRateLimit(`opencode-agent:${bucket}`, [
    { window: 60, limit: bucket === "status" ? 120 : 30 },
  ]);
  if (!rate.allowed) {
    return Response.json(
      { error: "Too many OpenCode agent requests" },
      {
        status: 429,
        headers: { ...getCloudAgentCorsHeaders(request), "Retry-After": "60" },
      }
    );
  }
  return null;
}

function json(request: Request, data: object, status = 200): Response {
  return Response.json(data, { status, headers: getCloudAgentCorsHeaders(request) });
}

export function openCodeTaskErrorResponse(request: Request, error: OpencodeTaskError): Response {
  return json(request, { error: error.message }, error.status);
}

const operations = new Map<string, Promise<Response>>();

// Serialize a poll, follow-up and interrupt on this task so a stale upstream snapshot
// cannot overwrite a newer admitted prompt or a confirmed cancellation.
async function runForTask(id: string, operation: () => Promise<Response>): Promise<Response> {
  const pending = operations.get(id);
  const current = pending ? pending.catch(() => undefined).then(operation) : operation();
  operations.set(id, current);
  try {
    return await current;
  } finally {
    if (operations.get(id) === current) operations.delete(id);
  }
}

export async function handleOpenCodeTask(
  request: Request,
  id: string,
  action:
    | { action: "cancel" | "status" | "delete" | "approve" }
    | { action: "message" | "start"; message: string }
): Promise<Response> {
  const bucket =
    action.action === "status" || action.action === "message" || action.action === "cancel"
      ? action.action
      : undefined;
  const authError = await requireOpenCodeTaskOperator(request, bucket);
  if (authError) return authError;

  return runForTask(id, async () => {
    try {
      const task = getCloudAgentTaskById(id);
      if (!task || task.provider_id !== OPENCODE_TASK_PROVIDER) {
        return json(request, { error: "Task not found" }, 404);
      }
      if (action.action === "delete") {
        if (task.status === "running" || task.status === "queued") {
          return json(
            request,
            { error: "Cancel the active OpenCode task before deleting it" },
            409
          );
        }
        deleteCloudAgentTask(id);
        return json(request, { success: true });
      }
      if (action.action === "approve") {
        return openCodeTaskErrorResponse(
          request,
          new OpencodeTaskError(400, "OpenCode task approval is managed in OpenCode")
        );
      }
      if (task.status === "cancelled") {
        if (action.action === "message" || action.action === "start") {
          return json(request, { error: "Cannot message a cancelled OpenCode task" }, 409);
        }
        return json(request, {
          data: serializeCloudAgentTask(task),
          ...(action.action === "cancel" ? { success: true } : {}),
        });
      }
      const credentials = getOpencodeTaskCredentials();
      if (!credentials || !task.external_id) {
        return json(request, { error: "OpenCode agent tasks are not configured" }, 503);
      }
      const binding = JSON.parse(task.options || "{}") as OpencodePromptBinding;
      if (action.action === "status") {
        const status = await opencodeV2Agent.getStatus(task.external_id, credentials, binding);
        updateCloudAgentTask(id, {
          status: status.status,
          activities: JSON.stringify(status.activities),
          result: status.result ? JSON.stringify(status.result) : null,
          error:
            status.status === "running" && binding.pendingHash
              ? task.error
              : (status.error ?? null),
          ...(status.status === "running"
            ? {}
            : {
                options: JSON.stringify({ binding: binding.binding, promptId: binding.promptId }),
              }),
          completed_at:
            status.status === "running" ? null : (task.completed_at ?? new Date().toISOString()),
        });
      } else if (action.action === "message" || action.action === "start") {
        const hash = hashOpencodePrompt(action.message);
        if (binding.pendingHash && binding.pendingHash !== hash) {
          return json(request, { error: "An OpenCode prompt is awaiting confirmation" }, 409);
        }
        if (!binding.pendingHash && (task.status === "running" || task.status === "queued")) {
          return json(request, { error: "Wait for the active OpenCode prompt to finish" }, 409);
        }

        const attempt = binding.pendingHash
          ? binding
          : reserveOpencodePrompt(binding.binding, action.message);
        if (!binding.pendingHash) {
          updateCloudAgentTask(id, {
            options: JSON.stringify(attempt),
            status: "running",
            result: null,
            error:
              "OpenCode prompt admission is unconfirmed. Retry the same message to confirm it.",
            completed_at: null,
          });
        }

        try {
          const activity = await opencodeV2Agent.sendMessage(
            task.external_id,
            action.message,
            credentials,
            attempt
          );
          updateCloudAgentTask(id, {
            options: JSON.stringify({ binding: attempt.binding, promptId: attempt.promptId }),
            status: "running",
            activities: JSON.stringify([
              ...serializeCloudAgentTask(task).activities.filter(
                (entry) => entry.id !== activity.id
              ),
              activity,
            ]),
            result: null,
            error: null,
            completed_at: null,
          });
        } catch {
          // The exact ID is durable. An explicit retry of the same text uses
          // OpenCode's idempotency instead of creating a second agent turn.
          const pending = getCloudAgentTaskById(id);
          return json(request, { data: pending ? serializeCloudAgentTask(pending) : null }, 202);
        }
      } else {
        await opencodeV2Agent.cancelTask(task.external_id, credentials, binding);
        updateCloudAgentTask(id, { status: "cancelled", completed_at: new Date().toISOString() });
      }
      const updated = getCloudAgentTaskById(id);
      const data = updated ? serializeCloudAgentTask(updated) : null;
      if (action.action === "start") {
        return json(request, { data: data ? { ...data, externalId: undefined } : null }, 201);
      }
      return json(request, { data, ...(action.action !== "status" ? { success: true } : {}) });
    } catch (error) {
      if (error instanceof OpencodeTaskError) return openCodeTaskErrorResponse(request, error);
      return json(request, { error: "Failed to process OpenCode task" }, 500);
    }
  });
}
