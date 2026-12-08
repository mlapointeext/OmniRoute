import { NextRequest, NextResponse } from "next/server";
import { getAgent } from "@/lib/cloudAgent/registry";
import type { CloudAgentTaskRow } from "@/lib/cloudAgent/db";
import {
  createCloudAgentTaskTable,
  insertCloudAgentTask,
  getAllCloudAgentTasks,
  getCloudAgentTasksByProvider,
  getCloudAgentTasksByStatus,
  getCloudAgentTaskById,
  deleteCloudAgentTask,
} from "@/lib/cloudAgent/db";
import {
  getCloudAgentCorsHeaders,
  getCloudAgentCredentials,
  requireCloudAgentManagementAuth,
  serializeCloudAgentTask,
} from "@/lib/cloudAgent/api";
import { OPENCODE_TASK_PROVIDER, OpencodeTaskError } from "@/lib/cloudAgent/agents/opencodeV2";
import {
  canListOpenCodeTasks,
  handleOpenCodeTask,
  openCodeTaskErrorResponse,
  requireOpenCodeTaskOperator,
} from "@/lib/cloudAgent/opencodeTaskApi";
import { CreateCloudAgentTaskSchema } from "@/lib/cloudAgent/types";
import pino from "pino";
import { sanitizeErrorMessage } from "@omniroute/open-sse/utils/error";

const logger = pino({ name: "cloud-agents-api" });

function getLimit(value: string | null): number {
  const parsed = Number.parseInt(value || "50", 10);
  if (!Number.isFinite(parsed)) return 50;
  return Math.max(1, Math.min(parsed, 500));
}

export async function OPTIONS(request: NextRequest) {
  return new NextResponse(null, { headers: getCloudAgentCorsHeaders(request) });
}

export async function GET(request: NextRequest) {
  try {
    const authError = await requireCloudAgentManagementAuth(request);
    if (authError) return authError;

    createCloudAgentTaskTable();

    const { searchParams } = new URL(request.url);
    const providerId = searchParams.get("provider");
    const status = searchParams.get("status");
    const limit = getLimit(searchParams.get("limit"));

    const includeOpenCode = await canListOpenCodeTasks(request);
    let tasks: CloudAgentTaskRow[];
    if (providerId) {
      tasks =
        providerId === OPENCODE_TASK_PROVIDER && !includeOpenCode
          ? []
          : getCloudAgentTasksByProvider(providerId, limit);
    } else if (status) {
      tasks = getCloudAgentTasksByStatus(
        status,
        limit,
        includeOpenCode ? null : OPENCODE_TASK_PROVIDER
      );
    } else {
      tasks = getAllCloudAgentTasks(limit, includeOpenCode ? null : OPENCODE_TASK_PROVIDER);
    }

    return NextResponse.json(
      {
        data: tasks.map(serializeCloudAgentTask),
      },
      { headers: getCloudAgentCorsHeaders(request) }
    );
  } catch (error) {
    return NextResponse.json(
      {
        error:
          sanitizeErrorMessage(error instanceof Error ? error.message : "Unknown error") ||
          "Internal server error",
      },
      { status: 500, headers: getCloudAgentCorsHeaders(request) }
    );
  }
}

export async function POST(request: NextRequest) {
  try {
    const authError = await requireCloudAgentManagementAuth(request);
    if (authError) return authError;

    const body: unknown = await request.json();
    if (
      body &&
      typeof body === "object" &&
      "providerId" in body &&
      body.providerId === OPENCODE_TASK_PROVIDER
    ) {
      const operatorError = await requireOpenCodeTaskOperator(request, "create");
      if (operatorError) return operatorError;
    }
    const validation = CreateCloudAgentTaskSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { error: "Validation failed", details: validation.error.issues },
        { status: 400, headers: getCloudAgentCorsHeaders(request) }
      );
    }

    const validated = validation.data;

    const agent = getAgent(validated.providerId);
    if (!agent) {
      if (validated.providerId === OPENCODE_TASK_PROVIDER) {
        return openCodeTaskErrorResponse(
          request,
          new OpencodeTaskError(503, "OpenCode agent tasks are not configured")
        );
      }
      return NextResponse.json(
        { error: `Unknown provider: ${validated.providerId}` },
        { status: 400, headers: getCloudAgentCorsHeaders(request) }
      );
    }

    const credentials = await getCloudAgentCredentials(validated.providerId);
    if (!credentials) {
      return NextResponse.json(
        {
          error: `No active credentials configured for cloud agent provider: ${validated.providerId}`,
        },
        { status: 400, headers: getCloudAgentCorsHeaders(request) }
      );
    }

    createCloudAgentTaskTable();
    const task = await agent.createTask(
      {
        prompt: validated.prompt,
        source: validated.source,
        options: validated.options || {},
      },
      credentials
    );

    insertCloudAgentTask({
      id: task.id,
      provider_id: task.providerId,
      external_id: task.externalId || null,
      status: task.status,
      prompt: task.prompt,
      source: JSON.stringify(task.source),
      options: JSON.stringify(task.opencode ?? task.options),
      result: null,
      activities: JSON.stringify(task.activities),
      error: task.opencode?.pendingHash
        ? "OpenCode prompt admission is unconfirmed. Retry the same message to confirm it."
        : null,
      created_at: task.createdAt,
      updated_at: task.updatedAt,
      completed_at: null,
    });
    if (task.providerId === OPENCODE_TASK_PROVIDER) {
      return await handleOpenCodeTask(request, task.id, { action: "start", message: task.prompt });
    }

    return NextResponse.json(
      {
        data: {
          id: task.id,
          providerId: task.providerId,
          externalId: task.externalId,
          status: task.status,
          prompt: task.prompt,
          source: task.source,
          options: task.options,
          createdAt: task.createdAt,
        },
      },
      { status: 201, headers: getCloudAgentCorsHeaders(request) }
    );
  } catch (error) {
    if (error instanceof OpencodeTaskError) return openCodeTaskErrorResponse(request, error);
    logger.error({ err: error }, "Failed to create cloud agent task");
    return NextResponse.json(
      {
        error:
          sanitizeErrorMessage(error instanceof Error ? error.message : "Unknown error") ||
          "Internal server error",
      },
      { status: 500, headers: getCloudAgentCorsHeaders(request) }
    );
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const authError = await requireCloudAgentManagementAuth(request);
    if (authError) return authError;

    createCloudAgentTaskTable();

    const { searchParams } = new URL(request.url);
    const taskId = searchParams.get("id");

    if (!taskId) {
      return NextResponse.json(
        { error: "Task ID required" },
        { status: 400, headers: getCloudAgentCorsHeaders(request) }
      );
    }

    if (getCloudAgentTaskById(taskId)?.provider_id === OPENCODE_TASK_PROVIDER) {
      return await handleOpenCodeTask(request, taskId, { action: "delete" });
    }
    deleteCloudAgentTask(taskId);

    return NextResponse.json({ success: true }, { headers: getCloudAgentCorsHeaders(request) });
  } catch (error) {
    return NextResponse.json(
      {
        error:
          sanitizeErrorMessage(error instanceof Error ? error.message : "Unknown error") ||
          "Internal server error",
      },
      { status: 500, headers: getCloudAgentCorsHeaders(request) }
    );
  }
}
