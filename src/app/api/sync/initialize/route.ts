import { requireManagementAuth } from "@/lib/api/requireManagementAuth";
import { isModelSyncSchedulerRunning } from "@/shared/services/modelSyncScheduler";

export function GET() {
  return Response.json({ initialized: false, modelSyncInitialized: isModelSyncSchedulerRunning() });
}

export async function POST(request: Request) {
  const authError = await requireManagementAuth(request);
  if (authError) return authError;
  return Response.json({ error: "Managed Cloud Sync has been retired." }, { status: 410 });
}
