import { NextResponse } from "next/server";

import { watcherUrl } from "@/lib/console";

export const dynamic = "force-dynamic";

// Pass the settlement watcher's payment ledger through same-origin.
export async function GET() {
  try {
    const upstream = await fetch(`${watcherUrl}/payments`, {
      cache: "no-store",
    });
    return new NextResponse(await upstream.text(), {
      status: upstream.status,
      headers: { "content-type": "application/json" },
    });
  } catch (error) {
    return NextResponse.json(
      { error: "watcher_unreachable", message: error.message },
      { status: 502 },
    );
  }
}
