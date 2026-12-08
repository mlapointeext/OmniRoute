import { requireManagementAuth } from "@/lib/api/requireManagementAuth";

export async function PUT(request: Request) {
  const authError = await requireManagementAuth(request, {
    alwaysRequireAuth: true,
    invalidApiKeyStatus: 401,
  });
  if (authError) return authError;
  return Response.json({ error: "Managed Cloud Sync has been retired." }, { status: 410 });
}
