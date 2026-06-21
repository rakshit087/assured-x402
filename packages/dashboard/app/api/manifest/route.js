import { NextResponse } from "next/server";

import { getConsole } from "@/lib/console";

export const dynamic = "force-dynamic";

// Expose the deployment manifest so remote MCP clients can discover contract
// addresses without needing a local copy of the deployments/ directory.
export async function GET() {
  try {
    const ctx = await getConsole();
    return NextResponse.json(ctx.manifest);
  } catch (error) {
    return NextResponse.json(
      { error: "manifest_unavailable", message: error.message },
      { status: 502 },
    );
  }
}
