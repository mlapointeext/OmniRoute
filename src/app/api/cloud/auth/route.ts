export function POST() {
  return Response.json({ error: "Managed Cloud Sync has been retired." }, { status: 410 });
}
