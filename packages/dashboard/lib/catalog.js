import "server-only";

import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

import { getAddress } from "ethers";

// ---------------------------------------------------------------------------
// Agent catalog. User-published providers live in a JSON file next to the app
// so they survive restarts without a database. Each entry carries the metadata
// shown in the marketplace plus the on-chain agentId minted at publish time.
// ---------------------------------------------------------------------------

const CATALOG_PATH = path.join(process.cwd(), "data", "agents.json");

async function ensureDir() {
  await mkdir(path.dirname(CATALOG_PATH), { recursive: true });
}

export async function readCatalog() {
  try {
    const raw = await readFile(CATALOG_PATH, "utf8");
    const data = JSON.parse(raw);
    return Array.isArray(data) ? data : [];
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

export async function addCatalogEntry(entry) {
  await ensureDir();
  const catalog = await readCatalog();
  catalog.push(entry);
  await writeFile(CATALOG_PATH, `${JSON.stringify(catalog, null, 2)}\n`, "utf8");
  return entry;
}

// Map a stored catalog row into the provider shape the marketplace consumes.
export function catalogToProvider(entry) {
  return {
    id: entry.id,
    name: entry.name,
    agentId: String(entry.agentId),
    blurb: entry.blurb,
    url: entry.url,
    price: entry.price ?? null,
    wallet: entry.wallet ?? null,
    published: true,
    walletBound: entry.walletBound ?? false,
    createdAt: entry.createdAt ?? null,
  };
}

// EIP-712 type for IdentityRegistry.setAgentWallet — the bound wallet must sign.
const SET_WALLET_TYPES = {
  SetAgentWallet: [
    { name: "agentId", type: "uint256" },
    { name: "newWallet", type: "address" },
    { name: "deadline", type: "uint256" },
  ],
};

/**
 * Register a new ERC-8004 agent identity on-chain and, when we can produce a
 * signature for the payout wallet, bind it. Returns the minted agentId and
 * whether the wallet binding succeeded.
 *
 * The provisioning signer (the console signer) owns the freshly minted agent.
 * Binding a payout wallet requires a signature from that wallet itself, so we
 * only attempt it when the wallet is one we can sign for: the console signer's
 * own address, or — on a local node — an unlocked account.
 */
export async function registerAgentOnChain(ctx, { name, blurb, url, wallet }) {
  const identity = ctx.identity.connect(ctx.signer);

  const metadata = JSON.stringify({ name, blurb, url, wallet });
  const agentURI = `data:application/json,${encodeURIComponent(metadata)}`;

  const registerTx = await identity["register(string)"](agentURI);
  await registerTx.wait();
  const agentId = (await ctx.identity.totalAgents()).toString();

  let walletBound = false;
  let bindTransaction = null;
  const desired = getAddress(wallet);

  // Find a signer able to authorize the bind for `desired`.
  let walletSigner = null;
  if (getAddress(ctx.buyerAddress) === desired) {
    walletSigner = ctx.signer;
  } else if (ctx.isLocal) {
    try {
      walletSigner = await ctx.provider.getSigner(desired);
    } catch {
      walletSigner = null;
    }
  }

  if (walletSigner) {
    try {
      const block = await ctx.provider.getBlock("latest");
      const deadline = (block?.timestamp ?? Math.floor(Date.now() / 1000)) + 120;
      const signature = await walletSigner.signTypedData(
        {
          name: "ERC8004 Identity Registry",
          version: "1",
          chainId: ctx.chainId,
          verifyingContract: await ctx.identity.getAddress(),
        },
        SET_WALLET_TYPES,
        { agentId, newWallet: desired, deadline },
      );
      const tx = await identity.setAgentWallet(
        agentId,
        desired,
        deadline,
        signature,
      );
      await tx.wait();
      walletBound = true;
      bindTransaction = tx.hash;
    } catch (err) {
      walletBound = false;
      console.error("[publish] wallet bind failed:", err.shortMessage || err.message);
    }
  }

  return {
    agentId,
    registerTransaction: registerTx.hash,
    bindTransaction,
    walletBound,
  };
}

// Surface a stable slug for a published provider id.
export function slugify(name) {
  const base = (name || "agent")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return `pub-${base || "agent"}-${Math.random().toString(36).slice(2, 7)}`;
}
