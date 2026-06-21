import { NextResponse } from "next/server";

import { getConsole, readWallet } from "@/lib/console";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const ctx = await getConsole();
    return NextResponse.json(await readWallet(ctx));
  } catch (error) {
    return NextResponse.json(
      { error: "console_unavailable", message: error.message },
      { status: 502 },
    );
  }
}
