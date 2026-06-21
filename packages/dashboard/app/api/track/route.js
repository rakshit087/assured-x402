import { NextResponse } from "next/server";

import { getAddress, isAddress } from "ethers";

import { fmtUsdc, getConsole, watcherUrl } from "@/lib/console";

export const dynamic = "force-dynamic";

// Spend tracker: given any wallet address, report its escrow activity — total
// committed, released to providers, reclaimed via refund, and still held —
// derived from the settlement watcher's ledger (built from on-chain Deposited
// events), plus the address's live USDC balance.
export async function GET(request) {
  const address = request.nextUrl.searchParams.get("address")?.trim();
  if (!address || !isAddress(address)) {
    return NextResponse.json(
      { error: "invalid_address", message: "a valid wallet address is required" },
      { status: 400 },
    );
  }
  const target = getAddress(address);

  try {
    const ctx = await getConsole();

    const [ledgerRes, balanceRaw] = await Promise.all([
      fetch(`${watcherUrl}/payments`, { cache: "no-store" }).then((r) =>
        r.ok ? r.json() : { payments: [], sync: null },
      ),
      ctx.usdc.balanceOf(target).catch(() => null),
    ]);

    const mine = (ledgerRes.payments ?? []).filter((p) => {
      try {
        return getAddress(p.payer) === target;
      } catch {
        return false;
      }
    });

    const totals = {
      payments: mine.length,
      committed: 0,
      released: 0,
      refunded: 0,
      held: 0,
    };
    for (const p of mine) {
      const amount = fmtUsdc(BigInt(p.amount ?? "0"), ctx.usdcDecimals);
      totals.committed += amount;
      if (p.status === "RELEASED") totals.released += amount;
      else if (p.status === "REFUNDED") totals.refunded += amount;
      else totals.held += amount;
    }

    return NextResponse.json({
      address: target,
      chainId: ledgerRes.sync?.chainId ?? String(ctx.chainId),
      network: ledgerRes.sync?.network ?? ctx.manifest.network,
      balance:
        balanceRaw === null ? null : fmtUsdc(balanceRaw, ctx.usdcDecimals),
      totals,
      payments: mine,
    });
  } catch (error) {
    return NextResponse.json(
      { error: "track_unavailable", message: error.message },
      { status: 502 },
    );
  }
}
