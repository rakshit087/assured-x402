# Assured x402

A machine-to-machine payment rail that routes [x402](https://x402.org) (HTTP 402 Payment Required) payments through an on-chain escrow. Sellers only get paid after independent delivery proof is submitted and a reputation-tiered dispute window passes — buyers get a refund if it never arrives.

## How it works

1. Buyer requests a resource → seller responds with a `402` quoting price and escrow terms
2. Buyer signs an EIP-3009 `ReceiveWithAuthorization` and retries with an `X-Payment` header
3. Facilitator verifies the signature and calls `AssuredEscrow.settleAndRecord()` — USDC moves from buyer to escrow
4. Seller delivers and submits an ERC-8004 validation proof (score 100) on-chain
5. Settlement watcher polls every 2s, calls `release()` once validation is complete and the dispute window has elapsed
6. If the seller rugs and the deadline passes, anyone can call `claimRefund()` to return funds to the buyer

Dispute windows are reputation-tiered: **UNKNOWN** (< 3 ratings) = 1 hour, **STANDARD** (≥ 3, avg ≥ 65) = 10 minutes, **TRUSTED** (≥ 10, avg ≥ 85) = instant.

## Packages

| Package | Port | Description |
|---|---|---|
| `packages/facilitator` | 3003 | Verifies x402 sigs, submits escrow transactions |
| `packages/seller` | 3001 / 3002 | Honest seller (validates) + rug seller (doesn't) |
| `packages/settlement` | 3004 | Polls chain, calls `release()` / tracks payments |
| `packages/buyer` | — | x402 client that signs and pays |
| `packages/dashboard` | 3000 | Next.js 15 live view of payment rails and provider tiers |
| `packages/mcp` | — | MCP server exposing `list_providers`, `buy_resource`, `check_status`, `claim_refund`, `wallet_balance` |

## Quick start

```bash
pnpm install
cp .env.example .env

# Terminal 1 — local blockchain
pnpm run node

# Terminal 2 — deploy contracts
pnpm run deploy:local

# Terminal 3 — all services
pnpm run services

# Terminal 4 — run both demo paths
pnpm run demo
```

Open `http://127.0.0.1:3000` to watch the honest path settle (`RELEASED`) and the rug path refund (`REFUNDED`).

45 tests cover the full lifecycle: `pnpm test`.

## MCP server

With services running, add to Claude Code:

```bash
claude mcp add assured-x402 \
  -e NETWORK_NAME=localhost \
  -e DASHBOARD_URL=http://127.0.0.1:3000 \
  -e WATCHER_URL=http://127.0.0.1:3004 \
  -- node /path/to/assured-x402/packages/mcp/index.js
```

## Future work

- **Fuji testnet deployment** — contracts deployed, addresses published on Snowtrace
- **`@assured-x402/sdk`** — extract buyer client into a typed, publishable npm package
- **Third-party validation** — prevent sellers from marking their own homework
- **Dispute / arbitration path** — on-chain challenge for bad-but-delivered work (the `DISPUTED` status exists but is unreachable)
- **Watcher durability** — persist payment records to SQLite; replay `Deposited` events on boot
- **Gated reputation** — tie feedback to a settled `paymentId` to prevent Sybil promotion

See [docs/docs.md](docs/docs.md) for full architecture and deployment guides, and [docs/audit.md](docs/audit.md) for the security review.