import { NextResponse } from "next/server";

import { isAddress } from "ethers";

import { addCatalogEntry, registerAgentOnChain, slugify } from "@/lib/catalog";
import { getConsole } from "@/lib/console";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

// Publish a user agent: mint an ERC-8004 identity on-chain and persist its
// marketplace metadata so it shows up alongside the built-in providers.
export async function POST(request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }

  const name = String(body.name ?? "").trim();
  const blurb = String(body.blurb ?? "").trim();
  const url = String(body.url ?? "").trim();
  const wallet = String(body.wallet ?? "").trim();
  const priceRaw = body.price;

  if (!name || !blurb || !url) {
    return NextResponse.json(
      { error: "missing_fields", message: "name, blurb and url are required" },
      { status: 400 },
    );
  }
  try {
    new URL(url);
  } catch {
    return NextResponse.json(
      { error: "invalid_url", message: "url must be a valid http(s) endpoint" },
      { status: 400 },
    );
  }
  if (!isAddress(wallet)) {
    return NextResponse.json(
      { error: "invalid_wallet", message: "wallet must be a valid address" },
      { status: 400 },
    );
  }
  const price =
    priceRaw === "" || priceRaw === undefined || priceRaw === null
      ? null
      : Number(priceRaw);
  if (price !== null && (!Number.isFinite(price) || price < 0)) {
    return NextResponse.json(
      { error: "invalid_price", message: "price must be a positive number" },
      { status: 400 },
    );
  }

  try {
    const ctx = await getConsole();
    const onchain = await registerAgentOnChain(ctx, { name, blurb, url, wallet });
    const entry = {
      id: slugify(name),
      name,
      blurb,
      url,
      wallet,
      price,
      agentId: onchain.agentId,
      walletBound: onchain.walletBound,
      registerTransaction: onchain.registerTransaction,
      bindTransaction: onchain.bindTransaction,
      createdAt: new Date().toISOString(),
    };
    await addCatalogEntry(entry);
    return NextResponse.json({ ok: true, agent: entry });
  } catch (error) {
    return NextResponse.json(
      { error: "publish_failed", message: error.shortMessage || error.message },
      { status: 502 },
    );
  }
}
