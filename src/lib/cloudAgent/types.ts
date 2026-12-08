import { z } from "zod";

export const CLOUD_AGENT_STATUS = {
  QUEUED: "queued",
  RUNNING: "running",
  AWAITING_APPROVAL: "awaiting_approval",
  COMPLETED: "completed",
  FAILED: "failed",
  CANCELLED: "cancelled",
} as const;

export type OpencodePromptBinding = {
  binding: string;
  promptId: string;
  pendingHash?: string;
};

export type CloudAgentStatus = (typeof CLOUD_AGENT_STATUS)[keyof typeof CLOUD_AGENT_STATUS];

export const CloudAgentStatusSchema = z.enum([
  "queued",
  "running",
  "awaiting_approval",
  "completed",
  "failed",
  "cancelled",
]);

export interface CloudAgentSource {
  repoName: string;
  repoUrl: string;
  branch?: string;
}

export interface CloudAgentResult {
  prUrl?: string;
  prNumber?: number;
  commitMessage?: string;
  diffUrl?: string;
  summary?: string;
  duration?: number;
  cost?: number;
}

export interface CloudAgentActivity {
  id: string;
  type: "plan" | "command" | "code_change" | "message" | "error" | "completion";
  content: string;
  timestamp: string;
  metadata?: Record<string, unknown>;
}

export interface CloudAgentTask {
  id: string;
  providerId: "jules" | "devin" | "codex-cloud" | "cursor-cloud" | "opencode-v2";
  externalId?: string;
  status: CloudAgentStatus;
  prompt: string;
  source: CloudAgentSource;
  options: {
    autoCreatePr?: boolean;
    planApprovalRequired?: boolean;
    environment?: Record<string, string>;
  };
  /** Private task binding for the operator-managed OpenCode endpoint. */
  opencode?: OpencodePromptBinding;
  result?: CloudAgentResult;
  activities: CloudAgentActivity[];
  error?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export const CloudAgentSourceSchema = z.object({
  repoName: z.string().min(1),
  repoUrl: z.string().url(),
  branch: z.string().optional(),
});

export const CloudAgentTaskOptionsSchema = z.object({
  autoCreatePr: z.boolean().optional(),
  planApprovalRequired: z.boolean().optional(),
  environment: z.record(z.string(), z.string()).optional(),
});

const ExistingTaskSchema = z.object({
  providerId: z.enum(["jules", "devin", "codex-cloud", "cursor-cloud"]),
  prompt: z.string().min(1).max(10000),
  source: CloudAgentSourceSchema,
  options: CloudAgentTaskOptionsSchema.optional(),
});

const OpenCodeTaskSchema = z.strictObject({
  providerId: z.literal("opencode-v2"),
  prompt: ExistingTaskSchema.shape.prompt,
  source: z.strictObject({
    repoName: CloudAgentSourceSchema.shape.repoName,
    repoUrl: CloudAgentSourceSchema.shape.repoUrl,
  }),
  options: z.strictObject({}).optional(),
});

export const CreateCloudAgentTaskSchema = z.discriminatedUnion("providerId", [
  ExistingTaskSchema,
  OpenCodeTaskSchema,
]);

export const UpdateCloudAgentTaskSchema = z.object({
  id: z.string().min(1),
  action: z.enum(["approve", "reject", "cancel", "message"]),
  message: z.string().optional(),
});
