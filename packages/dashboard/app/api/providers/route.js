import { NextResponse } from "next/server";

import { getConsole, getProviders, probeProvider, watcherAgents } from "@/lib/console";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const ctx = await getConsole();
    const agents = await watcherAgents();
    const list = await getProviders(ctx);
    const providers = await Promise.all(
      list.map(async (p) => {
        const probe = await probeProvider(ctx, p);
        const onchain = agents.get(p.agentId) ?? null;
        return {
          id: p.id,
          name: p.name,
          agentId: p.agentId,
          blurb: p.blurb,
          url: p.url,
          published: p.published ?? false,
          online: probe.online,
          price: probe.price ?? p.price ?? null,
          tier: onchain?.tier ?? "UNKNOWN",
          reputation:
            onchain?.reputation ?? { feedbackCount: 0, averageScore: 0 },
          totals: onchain?.totals ?? null,
          wallet: onchain?.wallet ?? p.wallet ?? null,
        };
      }),
    );
    return NextResponse.json({
      network: ctx.manifest.network,
      chainId: ctx.manifest.chainId,
      providers,
    });
  } catch (error) {
    return NextResponse.json(
      { error: "console_unavailable", message: error.message },
      { status: 502 },
    );
  }
}
