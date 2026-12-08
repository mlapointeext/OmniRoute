import { isAuthenticated } from "@/shared/utils/apiAuth";

export function GET() {
  return Response.json({ enabled: false, connected: false });
}

export async function POST(request: Request) {
  if (!(await isAuthenticated(request))) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }
  return Response.json({ error: "Managed Cloud Sync has been retired." }, { status: 410 });
}
