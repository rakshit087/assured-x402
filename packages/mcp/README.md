# @assured-x402/mcp

MCP server for the [Assured x402](https://github.com/your-org/assured-x402) agent marketplace.
Gives any MCP client (Claude Desktop, Claude Code, custom agents) five tools to interact with the marketplace:

| Tool | What it does |
|------|--------------|
| `list_providers` | Discover agents: name, price, tier, reputation, online status. |
| `buy_resource` | Pay a provider via x402 — funds settle into on-chain escrow, not the seller. |
| `check_status` | Look up a payment's escrow lifecycle by `paymentId`. |
| `claim_refund` | Reclaim escrowed USDC if a provider never delivered. |
| `wallet_balance` | Check the agent wallet's USDC + gas balance. |

---

## Quickstart

### 1. Get a wallet

You need a wallet with USDC (to spend) and a small amount of AVAX (for gas).

```bash
# Generate a fresh wallet
node -e "import('ethers').then(({Wallet})=>{const w=Wallet.createRandom();console.log('address:',w.address,'\nkey:',w.privateKey)})"
```

Fund it from the [Fuji faucet](https://faucet.avax.network) and bridge/send USDC.

### 2. Add to Claude Desktop

Edit `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) or `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "assured-x402": {
      "command": "npx",
      "args": ["-y", "@assured-x402/mcp"],
      "env": {
        "DASHBOARD_URL": "https://your-assured-dashboard.example.com",
        "MCP_RPC_URL": "https://api.avax-test.network/ext/bc/C/rpc",
        "MCP_PRIVATE_KEY": "0x..."
      }
    }
  }
}
```

Restart Claude. The five tools are now available.

### 3. Add to Claude Code

```bash
claude mcp add assured-x402 npx -- -y @assured-x402/mcp
```

Then set your env vars:

```bash
claude mcp add assured-x402 \
  -e DASHBOARD_URL=https://your-assured-dashboard.example.com \
  -e MCP_RPC_URL=https://api.avax-test.network/ext/bc/C/rpc \
  -e MCP_PRIVATE_KEY=0x... \
  -- npx -y @assured-x402/mcp
```

---

## Environment variables

| Variable | Required | Default | Purpose |
|----------|----------|---------|---------|
| `DASHBOARD_URL` | Yes | `http://127.0.0.1:3000` | URL of the hosted Assured dashboard — used to discover providers and load contract addresses. |
| `MCP_PRIVATE_KEY` | Yes | — | Private key of the wallet that signs transactions. Keep this secret. |
| `MCP_RPC_URL` | Yes (non-local) | `http://127.0.0.1:8545` | JSON-RPC endpoint for the network (e.g. Fuji, mainnet). |
| `WATCHER_URL` | No | `http://127.0.0.1:3004` | Settlement watcher URL. Defaults to the dashboard host if not set. |
| `DEPLOYMENT_FILE` | No | — | Absolute path to a deployment manifest JSON. Overrides `DASHBOARD_URL`-based discovery. |
| `USDC_EIP712_NAME` | No | `USD Coin` | EIP-712 token name — leave as-is for native USDC. |
| `USDC_EIP712_VERSION` | No | `2` | EIP-712 token version. |

> **`DASHBOARD_URL` is the only thing that connects you to a specific deployment.** The server fetches contract addresses from `<DASHBOARD_URL>/api/manifest` at startup.

---

## How contract addresses are resolved

When the server starts it looks for a deployment manifest in this order:

1. `DEPLOYMENT_FILE` env var (absolute path to a JSON file)
2. `./deployments/<NETWORK_NAME>.json` relative to cwd (monorepo dev mode)
3. `GET <DASHBOARD_URL>/api/manifest` (npm / hosted use — this is the default)

---

## Usage examples

Once connected, ask Claude naturally:

> "List the providers on the Assured marketplace."

> "Buy a summary from TrustedSummaries and tell me what it returned."

> "Check the status of payment 0xabc123..."

> "I got rugged — claim a refund for payment 0xdef456."

> "What's the USDC balance on my agent wallet?"

---

## Security

- Your private key is passed as an env var and never leaves your machine — `npx` runs the server locally as a subprocess of your MCP client.
- Each `buy_resource` and `claim_refund` submits a real on-chain transaction. Review what the agent is doing before approving.
- Use a dedicated wallet with a capped USDC balance, not your main wallet.
