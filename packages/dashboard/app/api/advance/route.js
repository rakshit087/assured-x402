import { NextResponse } from "next/server";

import { advanceTime, chainNow, getConsole } from "@/lib/console";

export const dynamic = "force-dynamic";

export async function POST(request) {
  try {
    const ctx = await getConsole();
    if (!ctx.isLocal) {
      return NextResponse.json(
        { error: "advance is only available on localhost" },
        { status: 400 },
      );
    }
    const body = await request.json().catch(() => ({}));
    const seconds = Number.parseInt(body.seconds ?? "3601", 10);
    await advanceTime(ctx, seconds);
    return NextResponse.json({ advanced: seconds, now: await chainNow(ctx) });
  } catch (error) {
    return NextResponse.json(
      { error: "console_unavailable", message: error.message },
      { status: 502 },
    );
  }
}
