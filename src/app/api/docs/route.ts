import { withBasePath } from "@/shared/utils/basePath";

export function GET() {
  return new Response(null, {
    status: 307,
    headers: { Location: withBasePath("/docs/api-explorer") },
  });
}
