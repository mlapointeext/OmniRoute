import { createHash } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { isAuthenticated } from "@/shared/utils/apiAuth";
import { getAutoUpdateConfig } from "@/lib/system/autoUpdate";
import { readInstalledOmnirouteVersion } from "@/lib/system/globalPackagePath";
import { describeReleaseChannels } from "@/lib/system/releaseChannel";
import { APP_CONFIG } from "@/shared/constants/appConfig";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  if (!(await isAuthenticated(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const current = APP_CONFIG.version;
  const channel = getAutoUpdateConfig().mode;
  const installedVersion = channel === "npm" ? await readInstalledOmnirouteVersion() : null;
  const { releaseChannel, channels } = describeReleaseChannels(current, null, null);
  const body = JSON.stringify({
    current,
    installedVersion,
    restartRequired: installedVersion !== null && installedVersion !== current,
    latest: "unavailable",
    updateAvailable: false,
    updateCheckDisabled: true,
    channel,
    autoUpdateSupported: false,
    autoUpdateError: null,
    manualUpdateCommand: null,
    news: null,
    releaseChannel,
    channels,
  });
  const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
  const headers = { "Cache-Control": "private, no-cache, must-revalidate", ETag: etag };
  const validators = request.headers.get("If-None-Match")?.split(",").map((value) => value.trim());
  if (validators?.some((value) => value === etag || value === `W/${etag}`)) {
    return new NextResponse(null, { status: 304, headers });
  }
  return new NextResponse(body, { headers: { ...headers, "Content-Type": "application/json" } });
}

export async function POST(request: NextRequest) {
  if (!(await isAuthenticated(request))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return NextResponse.json(
    { success: false, error: "Install an operator-supplied local artifact to upgrade OmniRoute." },
    { status: 410 }
  );
}
