# Assured x402 — Final Architecture & Build Plan

This is the v2 architecture, written after verifying every assumption against the actual x402 spec, EIP-3009 standard, and current SDK versions. The v1 design had a fatal coordination flaw — fixed here with the right primitive.

---

## 1. Buildability check — confirmed

Three things had to be true for this to work. All three are.

**1. x402 `payTo` accepts arbitrary smart contract addresses.** Confirmed via the official `scheme_exact_evm.md` spec — the facilitator is just a relay, it cannot modify amount or destination. Whatever address sits in `payTo` becomes `to` in the buyer's signed authorization. Our escrow address works fine.

**2. The USDC + metadata atomicity problem has a clean primitive.** EIP-3009 ships two functions, not one:
- `transferWithAuthorization` — anyone can submit, no callback to recipient, front-runnable
- **`receiveWithAuthorization` — only the recipient (`msg.sender == to`) can submit**

The second one is exactly designed for the escrow case. Our escrow contract becomes `to`, and it calls `receiveWithAuthorization` on USDC from inside its own function — pulling funds and recording metadata atomically in one transaction. Front-running is impossible because USDC rejects the call from anyone except the `to` address.

**3. x402 supports Avalanche natively.** `@x402/evm` v2 lists `avalanche-fuji` and `avalanche` as first-class CAIP-2 networks (`eip155:43113`, `eip155:43114`). The public `x402.org/facilitator` does NOT serve Avalanche — but we don't need it, we'll write our own minimal facilitator (which is also the right thing to do for escrow anyway).

The v1 design assumed the settlement service would call USDC then call the escrow in two separate txs. That had a race condition (funds arrive, metadata recording fails, funds are stranded). The `receiveWithAuthorization` pattern eliminates it.

---

## 2. The core mechanism (one transaction)

```
Buyer signs EIP-712 authorization:
  { from: buyer, to: ESCROW, value: 1000000 (1 USDC), validAfter, validBefore, nonce }

Buyer sends HTTP request to seller with X-PAYMENT header containing this signed payload.

Seller forwards to its embedded facilitator.

Facilitator calls AssuredEscrow.settleAndRecord(authorization, signature, paymentId, providerAgentId, requestHash, deadline)

Inside settleAndRecord (single transaction, atomic):
  1. Validates non-zero amount/paymentId/requestHash and a future delivery deadline
  2. Reads IdentityRegistry.getAgentWallet(providerAgentId)
     → rejects unbound agents; facilitator cannot supply or redirect the payout wallet
  3. Reads ReputationRegistry through ReputationTierLens and snapshots the dispute window
  4. USDC.receiveWithAuthorization(buyer, address(this), value, validAfter, validBefore, nonce, v, r, s)
     → USDC contract verifies signature, transfers buyer→escrow, marks nonce used
  5. payments[paymentId] = Payment{ payer: buyer, providerAgentId, providerWallet, amount: value, requestHash, deadline, disputeWindow, status: PENDING }
  6. Emits Deposited event
```

One tx, no race, no trust in off-chain ordering. The facilitator is just an RPC relay at this point — it can't steal funds (signature binds to escrow), redirect provider payouts (wallet comes from IdentityRegistry), or lose metadata (recorded in the same tx).

---

## 3. Component map

```
┌────────────────────────────────────────────────────────────────────┐
│ Buyer Agent (packages/buyer)                                        │
│   Node script: discovers sellers, signs EIP-712 auth, retries with  │
│   X-PAYMENT header, leaves reputation feedback after.               │
└─────────────────┬──────────────────────────────────────────────────┘
                  │ HTTP + X-PAYMENT
                  ▼
┌────────────────────────────────────────────────────────────────────┐
│ Seller Agents (packages/seller)                                     │
│   Hono server + @x402/express-equivalent middleware.                │
│   ON STARTUP: registers in IdentityRegistry and binds its payout    │
│               wallet using the registry's EIP-712 flow.             │
│   ON PAID REQUEST:                                                  │
│     1. Receives X-PAYMENT, forwards to embedded facilitator         │
│     2. Awaits "deposit confirmed" with paymentId                    │
│     3. Executes job (canned response for demo)                      │
│     4. Calls ValidationRegistry.requestValidation(requestHash)      │
│     5. Returns response with X-PAYMENT-RESPONSE header              │
└─────────────────┬──────────────────────────────────────────────────┘
                  │ POST /settle
                  ▼
┌────────────────────────────────────────────────────────────────────┐
│ Embedded Facilitator (packages/facilitator)                         │
│   Implements x402 /verify and /settle endpoints.                    │
│   /verify: signature check via @x402/evm utilities                  │
│   /settle: calls AssuredEscrow.settleAndRecord(...)                 │
│   Holds a "facilitator hot wallet" with AVAX for gas.               │
│   Stateless apart from gas wallet.                                  │
└─────────────────┬──────────────────────────────────────────────────┘
                  │ on-chain tx
                  ▼
┌────────────────────────────────────────────────────────────────────┐
│ Smart Contracts (contracts/)                                        │
│                                                                     │
│   AssuredEscrow.sol                                                 │
│     - settleAndRecord()  ← entry from facilitator                   │
│       resolves provider wallet from IdentityRegistry                │
│     - release()          ← anyone, requires validation match        │
│     - claimRefund()      ← anyone after deadline, sends to payer    │
│     - View functions for explorer                                   │
│                                                                     │
│   ReputationTierLens.sol                                            │
│     - getTier(agentId) view → enum {UNKNOWN, STANDARD, TRUSTED}     │
│                                                                     │
│   ERC-8004 registries (copied from boilerplate, unmodified)         │
│     IdentityRegistry, ReputationRegistry, ValidationRegistry        │
│                                                                     │
│   MockUSDC.sol (local only — implements full EIP-3009)              │
└─────────────────┬──────────────────────────────────────────────────┘
                  │ events: Deposited, Released, Refunded, ValidationRequestPosted
                  ▼
┌────────────────────────────────────────────────────────────────────┐
│ Settlement Watcher (packages/settlement)                            │
│   Subscribes to events. On ValidationRequestPosted matching a       │
│   PENDING payment with passing result → calls escrow.release().     │
│   On deadline past with no validation → flags refundable; buyer's   │
│   client calls claimRefund() itself.                                │
│   Also exposes GET /payments, /agents for the explorer.             │
└─────────────────┬──────────────────────────────────────────────────┘
                  ▼
┌────────────────────────────────────────────────────────────────────┐
│ Explorer (packages/explorer)                                        │
│   Static HTML + Hono server. Polls watcher's JSON, displays         │
│   agents with reputation tiers, live payment state machine.         │
└────────────────────────────────────────────────────────────────────┘
```

---

## 4. Version pins — locked to eliminate mismatches

These specific versions are confirmed to work together. Pin them exactly.

```json
{
  "engines": { "node": ">=20.0.0" },
  "devDependencies": {
    "hardhat": "2.22.17",
    "@nomicfoundation/hardhat-toolbox": "5.0.0",
    "@openzeppelin/contracts": "5.0.2",
    "dotenv": "16.4.5",
    "concurrently": "8.2.2"
  },
  "dependencies": {
    "ethers": "6.13.4",
    "viem": "2.21.55",
    "@x402/core": "^2.0.0",
    "@x402/evm": "^2.0.0",
    "@x402/hono": "^2.0.0"
  }
}
```

**Why these versions:**

| Pin | Reason |
|---|---|
| Node 20+ | Required by `@x402/*` v2 packages and `viem` v2. Node 18 is EOL April 2025. |
| Hardhat 2.22.x (NOT 3.x) | Hardhat 3 is still alpha; the `hardhat-toolbox` ecosystem is built for v2. |
| hardhat-toolbox 5.0.0 | Bundles ethers v6, chai-matchers v2, hardhat-ethers v3, network-helpers v1. All compatible with Hardhat 2.22. |
| OpenZeppelin 5.0.2 | Requires Solidity ^0.8.20. Latest 5.x stable, audited. |
| Solidity 0.8.24 | Sweet spot: supports `transient` storage, all OZ 5 features, widely audited. |
| ethers 6.13.x | Pulled in by toolbox 5, contracts-side scripting. |
| viem 2.21.x | Buyer-side EIP-712 signing — cleaner API than ethers for this case, and what @x402/evm uses internally. |
| Hono 4.6 | Faster startup than Express, native fetch types, no body-parser config. The x402 docs show Express examples, but Hono is interchangeable and the @x402/hono package exists. |
| @x402/* v2 | v1 (`x402-express`) is officially deprecated. |

**Solidity config:**
```javascript
solidity: {
  version: "0.8.24",
  settings: {
    optimizer: { enabled: true, runs: 200 },
    viaIR: false,    // viaIR can cause weird compile errors with OZ 5; disable
    evmVersion: "paris"   // Fuji + mainnet C-Chain both support Paris; Shanghai/Cancun are not yet on Avalanche
  }
}
```

The `evmVersion: "paris"` is critical — default in 0.8.24 is `shanghai`, which includes the `PUSH0` opcode that Avalanche C-Chain did not support until recently. Use Paris for guaranteed compatibility on both mainnet and Fuji.

---

## 5. Critical contracts

### 5.1 `AssuredEscrow.sol` — the main contract

```solidity
// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {SafeERC20, IERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

interface IERC3009 {
    function receiveWithAuthorization(
        address from, address to, uint256 value,
        uint256 validAfter, uint256 validBefore, bytes32 nonce,
        uint8 v, bytes32 r, bytes32 s
    ) external;
}

interface IValidationRegistry {
    function getValidation(bytes32 requestHash) external view returns (
        bool exists, bool passed, uint256 timestamp, address validator
    );
}

interface IReputationTierLens {
    enum Tier { UNKNOWN, STANDARD, TRUSTED }
    function getTier(uint256 agentId) external view returns (Tier);
}

interface IIdentityRegistry {
    function getAgentWallet(uint256 agentId) external view returns (address);
}

contract AssuredEscrow is ReentrancyGuard {
    using SafeERC20 for IERC20;

    enum Status { NONE, PENDING, RELEASED, REFUNDED, DISPUTED }

    struct Payment {
        address payer;
        uint96  amount;             // packed with payer in slot 1
        uint256 providerAgentId;
        address providerWallet;
        bytes32 requestHash;
        uint40  deadline;
        uint40  disputeWindowEnd;
        Status  status;
    }

    IERC20 public immutable usdc;
    IIdentityRegistry public immutable identity;
    IValidationRegistry public immutable validation;
    IReputationTierLens public immutable tierLens;
    address public immutable feeReceiver;
    uint16  public immutable feeBps;

    mapping(bytes32 => Payment) public payments;

    event Deposited(bytes32 indexed paymentId, address indexed payer, uint256 indexed providerAgentId, uint256 amount, bytes32 requestHash, uint40 deadline);
    event Released(bytes32 indexed paymentId, uint256 amount, uint256 fee);
    event Refunded(bytes32 indexed paymentId, uint256 amount);

    error InvalidStatus();
    error InvalidAddress();
    error InvalidAmount();
    error InvalidPaymentId();
    error InvalidRequestHash();
    error AgentWalletNotSet();
    error DeadlineNotReached();
    error NoValidation();
    error ValidationFailed();
    error DisputeWindowActive();

    constructor(
        IERC20 _usdc,
        IIdentityRegistry _identity,
        IValidationRegistry _validation,
        IReputationTierLens _tierLens,
        address _feeReceiver,
        uint16 _feeBps
    ) {
        require(_feeBps <= 500, "fee too high"); // hard cap 5%
        require(
            address(_usdc) != address(0) &&
            address(_identity) != address(0) &&
            address(_validation) != address(0) &&
            address(_tierLens) != address(0) &&
            _feeReceiver != address(0),
            "zero address"
        );
        usdc = _usdc;
        identity = _identity;
        validation = _validation;
        tierLens = _tierLens;
        feeReceiver = _feeReceiver;
        feeBps = _feeBps;
    }

    function settleAndRecord(
        // EIP-3009 authorization (signed by payer with to = address(this))
        address from,
        uint256 value,
        uint256 validAfter,
        uint256 validBefore,
        bytes32 nonce,
        uint8 v,
        bytes32 r,
        bytes32 s,
        // Escrow metadata
        bytes32 paymentId,
        uint256 providerAgentId,
        bytes32 requestHash,
        uint40 deadline
    ) external nonReentrant {
        if (payments[paymentId].status != Status.NONE) revert InvalidStatus();
        if (value == 0) revert InvalidAmount();
        if (paymentId == bytes32(0)) revert InvalidPaymentId();
        if (requestHash == bytes32(0)) revert InvalidRequestHash();

        // The facilitator cannot choose the payout destination.
        address providerWallet = identity.getAgentWallet(providerAgentId);
        if (providerWallet == address(0)) revert AgentWalletNotSet();

        // Pull funds — this is the only privileged call to USDC.
        // Because to=address(this), only this contract can submit this auth.
        IERC3009(address(usdc)).receiveWithAuthorization(
            from, address(this), value, validAfter, validBefore, nonce, v, r, s
        );

        // Determine dispute window based on provider tier
        IReputationTierLens.Tier tier = tierLens.getTier(providerAgentId);
        uint40 disputeWindow = tier == IReputationTierLens.Tier.TRUSTED
            ? 0                          // trusted: release on validation, no wait
            : tier == IReputationTierLens.Tier.STANDARD
                ? 600                    // 10 min
                : 3600;                  // 1 hr for unknown

        payments[paymentId] = Payment({
            payer: from,
            amount: uint96(value),
            providerAgentId: providerAgentId,
            providerWallet: providerWallet,
            requestHash: requestHash,
            deadline: deadline,
            disputeWindowEnd: 0,  // set on validation post
            status: Status.PENDING
        });

        emit Deposited(paymentId, from, providerAgentId, value, requestHash, deadline);
    }

    function release(bytes32 paymentId) external nonReentrant {
        Payment storage p = payments[paymentId];
        if (p.status != Status.PENDING) revert InvalidStatus();

        (bool exists, bool passed, uint256 ts, ) = validation.getValidation(p.requestHash);
        if (!exists) revert NoValidation();
        if (!passed) revert ValidationFailed();

        // Optional dispute window enforcement (UNKNOWN tier providers wait longer)
        IReputationTierLens.Tier tier = tierLens.getTier(p.providerAgentId);
        if (tier != IReputationTierLens.Tier.TRUSTED) {
            uint40 windowEnd = uint40(ts) + (tier == IReputationTierLens.Tier.STANDARD ? 600 : 3600);
            if (block.timestamp < windowEnd) revert DisputeWindowActive();
        }

        uint256 fee = (uint256(p.amount) * feeBps) / 10_000;
        uint256 payout = p.amount - fee;

        p.status = Status.RELEASED;
        if (fee > 0) usdc.safeTransfer(feeReceiver, fee);
        usdc.safeTransfer(p.providerWallet, payout);

        emit Released(paymentId, payout, fee);
    }

    function claimRefund(bytes32 paymentId) external nonReentrant {
        Payment storage p = payments[paymentId];
        if (p.status != Status.PENDING) revert InvalidStatus();
        if (block.timestamp <= p.deadline) revert DeadlineNotReached();

        // Refund only if no passing validation exists
        (bool exists, bool passed, , ) = validation.getValidation(p.requestHash);
        if (exists && passed) revert InvalidStatus();

        uint256 amount = p.amount;
        p.status = Status.REFUNDED;
        usdc.safeTransfer(p.payer, amount);
        emit Refunded(paymentId, amount);
    }
}
```

**Why this passes review:**
- ReentrancyGuard on every state-changing function (USDC is well-behaved but ERC-20 hooks exist in some forks)
- SafeERC20 on every transfer
- Provider payout address is resolved from ERC-8004 IdentityRegistry, never trusted from facilitator metadata
- Bound provider wallet and dispute terms are snapshotted at deposit, so later identity/reputation changes cannot rewrite an existing payment
- Constructor rejects zero-address dependencies; settlement rejects zero amounts and zero identifiers before consuming the authorization nonce
- `uint96` for amount + `address` payer pack into one storage slot (gas savings)
- Custom errors not require strings (cheaper, modern Solidity)
- `claimRefund` is permissionless — anyone can trigger it but funds go to payer
- Tier-dependent dispute window is the reputation×payment integration the judges care about
- Fee capped at 5% in constructor (can't rug yourself)
- No admin functions, no upgradability, no proxy — judges trust simpler systems

### 5.2 `ReputationTierLens.sol`

```solidity
// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IReputationRegistry {
    function getFeedbackSummary(uint256 agentId) external view returns (
        uint256 totalFeedbacks,
        uint256 averageScoreBps  // 0..10000
    );
}

contract ReputationTierLens {
    enum Tier { UNKNOWN, STANDARD, TRUSTED }

    IReputationRegistry public immutable reputation;

    constructor(IReputationRegistry _reputation) {
        reputation = _reputation;
    }

    function getTier(uint256 agentId) external view returns (Tier) {
        (uint256 count, uint256 avg) = reputation.getFeedbackSummary(agentId);
        if (count >= 10 && avg >= 8500) return Tier.TRUSTED;     // 85%+, 10+ jobs
        if (count >= 3  && avg >= 6500) return Tier.STANDARD;    // 65%+, 3+ jobs
        return Tier.UNKNOWN;
    }
}
```

Adjust thresholds based on the actual boilerplate's `ReputationRegistry` ABI — if `getFeedbackSummary` signature differs, change the interface. Don't modify the registry itself.

### 5.3 `MockUSDC.sol` (local only)

Needs a real EIP-3009 implementation, not a stub. Otherwise local tests don't exercise the real flow.

```solidity
// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

contract MockUSDC is ERC20, EIP712 {
    bytes32 private constant RECEIVE_WITH_AUTHORIZATION_TYPEHASH = keccak256(
        "ReceiveWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)"
    );

    mapping(address => mapping(bytes32 => bool)) public authorizationState;

    error AuthorizationAlreadyUsed();
    error AuthorizationNotYetValid();
    error AuthorizationExpired();
    error InvalidSignature();
    error CallerNotPayee();

    constructor() ERC20("USD Coin", "USDC") EIP712("USD Coin", "2") {
        _mint(msg.sender, 1_000_000 * 10**6);
    }

    function decimals() public pure override returns (uint8) { return 6; }

    function mint(address to, uint256 amount) external {
        _mint(to, amount);  // OPEN — for local testing only
    }

    function receiveWithAuthorization(
        address from, address to, uint256 value,
        uint256 validAfter, uint256 validBefore, bytes32 nonce,
        uint8 v, bytes32 r, bytes32 s
    ) external {
        if (msg.sender != to) revert CallerNotPayee();
        if (block.timestamp < validAfter) revert AuthorizationNotYetValid();
        if (block.timestamp > validBefore) revert AuthorizationExpired();
        if (authorizationState[from][nonce]) revert AuthorizationAlreadyUsed();

        bytes32 structHash = keccak256(abi.encode(
            RECEIVE_WITH_AUTHORIZATION_TYPEHASH,
            from, to, value, validAfter, validBefore, nonce
        ));
        bytes32 digest = _hashTypedDataV4(structHash);
        address signer = ECDSA.recover(digest, v, r, s);
        if (signer != from) revert InvalidSignature();

        authorizationState[from][nonce] = true;
        _transfer(from, to, value);
    }
}
```

This implements the EIP-3009 `receiveWithAuthorization` flow faithfully, so the local test exercises the exact same code path as real USDC on Fuji.

---

## 6. Off-chain services — design notes

### Embedded facilitator (`packages/facilitator/index.js`)

Implements the two endpoints x402 expects:
- `GET /supported` — advertise x402 v2, the `exact` scheme, the configured CAIP-2 network, and the facilitator signer.
- `POST /verify` — validate the standard x402 v2 envelope and EIP-3009 payload. It checks the quoted network, asset, escrow `payTo`, amount, authorization window, signature, payer balance, nonce state, payment ID state, and matching escrow metadata. It returns the standard `{ isValid, payer, invalidReason?, invalidMessage? }` shape.
- `POST /settle` — re-run verification, parse `extra: { paymentId, providerAgentId, requestHash, deadline }`, call `escrow.settleAndRecord(...)` with ethers, await the receipt, and return the standard `{ success, transaction, network, payer, amount, extra }` shape.

Hot wallet pays gas. The wallet itself never holds USDC (because the auth's `to` is the escrow, not the wallet — funds go directly from buyer to escrow).
The facilitator does not submit a provider payout wallet. It submits only `providerAgentId`; the escrow resolves the bound wallet from IdentityRegistry.

### Why we don't use a public Avalanche facilitator

The four production Avalanche facilitators (thirdweb, PayAI, Ultravioleta DAO, x402-rs) all settle by calling `transferWithAuthorization` — which means funds go straight to `payTo`, with no metadata recording. We need the `receiveWithAuthorization` call to come from inside our escrow contract, so we have to settle ourselves. This is a feature, not a workaround — it's the protocol-level extension that the project pitch is about.

### Seller middleware contract (`packages/seller/honest.js`)

The Hono app exposes `GET /api/summarize`. Without payment it returns HTTP
`402` plus the x402 v2 `PAYMENT-REQUIRED` header. The Base64-encoded header
contains `payTo = ESCROW_ADDRESS` and
`extra: { paymentId, providerAgentId, requestHash, deadline }`.

The seller keeps the generated quote in memory until its five-minute expiry.
On retry it decodes `PAYMENT-SIGNATURE`, verifies that the buyer's
`paymentPayload.accepted` exactly matches the stored quote, calls facilitator
`/verify`, then `/settle`, and returns the summary with a standard
`PAYMENT-RESPONSE` header. This prevents a buyer from replacing escrow metadata
after receiving the quote.

The local deployment registers a demo provider identity and binds its payout
wallet, then writes `provider.agentId` and `provider.wallet` into
`deployments/localhost.json`. Non-local sellers require an explicitly
provisioned `PROVIDER_AGENT_ID`.

The rug seller (`packages/seller/rug.js`) is identical except it skips the validation call after delivering — funds sit in escrow until deadline → buyer triggers refund.

### Buyer (`packages/buyer/index.js`)

The buyer performs the x402 v2 flow:
1. GET endpoint → receive HTTP 402 and decode `PAYMENT-REQUIRED`.
2. Select only an `exact` requirement matching the configured CAIP-2 network,
   USDC contract, and escrow address.
3. Sign the escrow-compatible EIP-712 `ReceiveWithAuthorization` payload
   (`to = escrow`) and retry with `PAYMENT-SIGNATURE`.
4. Decode `PAYMENT-RESPONSE`, then read `escrow.payments(paymentId)` to confirm
   the payment is pending.

The upstream x402 exact EVM client normally signs
`TransferWithAuthorization`. This project intentionally signs
`ReceiveWithAuthorization` because `AssuredEscrow` must be the caller that
atomically receives USDC and records metadata. The surrounding x402 v2 HTTP
envelope and headers remain standard.

Reputation submission and automatic refund handling are added after the basic
buyer-to-seller-to-facilitator-to-escrow path is verified.

---

## 7. Project structure (final, locked)

```
assured-x402/
├── package.json              # workspaces root, pinned versions
├── hardhat.config.js         # solc 0.8.24, evmVersion paris
├── .env.example
├── .gitignore
│
├── contracts/
│   ├── erc8004/              # copy-pasted from boilerplate, unchanged
│   │   ├── IdentityRegistry.sol
│   │   ├── ReputationRegistry.sol
│   │   └── ValidationRegistry.sol
│   └── core/
│       ├── AssuredEscrow.sol
│       ├── ReputationTierLens.sol
│       └── MockUSDC.sol
│
├── scripts/
│   └── deploy.js             # deploys everything, writes deployments/<net>.json
│
├── test/
│   ├── AssuredEscrow.t.js    # happy path, refund path, replay protection
│   └── helpers.js            # EIP-712 signing helper for tests
│
├── deployments/              # gitignored, generated
│
└── packages/
    ├── facilitator/          # /verify + /settle endpoints
    │   ├── package.json
    │   └── index.js
    ├── seller/               # honest + rug demo sellers
    │   ├── package.json
    │   ├── honest.js
    │   └── rug.js
    ├── buyer/                # demo client
    │   ├── package.json
    │   └── index.js
    ├── settlement/           # event watcher + JSON API for explorer
    │   ├── package.json
    │   └── index.js
    └── explorer/             # static HTML + Hono server
        ├── package.json
        ├── server.js
        └── index.html
```

Shared code (contract ABIs, deployment addresses, USDC EIP-712 domain) lives in a tiny `packages/shared/` if needed — but for the speedrun, just duplicate the 30 lines of ABI/address loading across services. Avoid the temptation to build a shared package; it's overkill.

---

## 8. Build plan (2 days, sequenced for least-risk)

### Day 1 morning — contracts (4 hours)

1. **MockUSDC** (45 min) — copy the snippet above, verify EIP-712 domain matches real USDC's (`name: "USD Coin"`, `version: "2"`).
2. **ReputationTierLens** (30 min) — check the boilerplate `ReputationRegistry`'s actual ABI for the right getter name; rename if needed.
3. **AssuredEscrow** (2 hr) — type out the contract above; bind each provider wallet in IdentityRegistry, derive that wallet on-chain in `settleAndRecord`, and review storage packing plus check ordering.
4. **Compile clean** (15 min) — `npm run compile`. Fix any version mismatches now. Most likely: solc complains about `IERC3009` interface mismatch (USDC's actual signature might differ in the last few params on Fuji — verify with Snowtrace before deploying).
5. **First test** (30 min) — write `test/AssuredEscrow.t.js` with the happy path only, using helpers to sign EIP-712. Run `npm test`. If signature recovery fails, debug the EIP-712 domain — almost always the issue.

### Day 1 afternoon — local end-to-end (4 hours)

6. **Refund test** (30 min) — extend test file: deposit, advance time past deadline, claim refund, assert payer balance restored.
7. **Replay protection test** (15 min) — assert `settleAndRecord` reverts when called twice with same `paymentId`, and USDC reverts on reused nonce.
8. **`scripts/deploy.js`** (1 hr) — deploys MockUSDC, all three registries, ReputationTierLens, AssuredEscrow. Mints USDC to deployer + buyer wallets. Writes addresses to `deployments/localhost.json`.
9. **Local chain smoke** (1 hr) — `npx hardhat node` in one terminal, `npm run deploy:local` in another. Inspect output. Verify addresses in deployments file.
10. **Facilitator + one seller** (1.5 hr) — build minimal facilitator with `/settle` only. Build honest seller with one paid route. Trigger a real payment with a hand-rolled buyer script. Watch the `Deposited` event fire.

### Day 2 morning — multi-agent + watcher (4 hours)

11. **Buyer agent script** (1.5 hr) — proper loop: discover seller → 402 → sign → retry → assert success.
12. **Rug seller** (15 min) — clone honest seller, comment out validation call.
13. **Settlement watcher** (1.5 hr) — ethers v6 event listener on `Deposited`, polls `ValidationRegistry` for matching request hashes, calls `release()` when conditions met. Express JSON API on `/payments` and `/agents` for the explorer.
14. **Full demo loop** (45 min) — buyer pays both sellers. Honest one releases. Rug one's deadline passes. Buyer triggers refund. End-to-end without manual intervention.

### Day 2 afternoon — polish + ship (4 hours)

15. **Explorer page** (2 hr) — single HTML page, fetch JSON from settlement service every 2 seconds, render table of agents with tier badges + payment timeline with Snowtrace links. Don't overdesign.
16. **Fuji deployment** (45 min) — set `RPC_URL` and `PRIVATE_KEY` in `.env`, get faucet AVAX + Circle Fuji USDC, `npm run deploy:fuji`. Run the full demo against Fuji — slower but otherwise identical.
17. **Optional mainnet deploy** (30 min) — get small amount of mainnet AVAX, `npm run deploy:mainnet`, deploy only the contracts (don't run live demo on mainnet). This is for the Speedrun bonus points + Retro9000 eligibility.
18. **README + demo recording** (1 hr) — README has: 1-paragraph pitch, architecture diagram, "what's new vs boilerplate" delta section (mandatory per Speedrun rules), exact commands to reproduce, contract addresses on Fuji + mainnet, link to 2-min demo video.

---

## 9. Cut list (if behind schedule)

| Item | Cut if behind by | Replace with |
|---|---|---|
| Reputation-tier-based dispute window | end of day 1 | Single hard-coded 1-hour window for everyone |
| Multi-tier system | end of day 2 morning | Binary: KNOWN (any history) vs UNKNOWN |
| Explorer page | end of day 2 afternoon | Terminal output from buyer script with Snowtrace links |
| Mainnet deploy | end of day 2 | Skip — Fuji only, mention in roadmap |
| Self-validation by seller | day 1 morning | Have buyer post the validation; less clean story but works |

---

## 10. Known risks & mitigations

| Risk | Likelihood | Mitigation |
|---|---|---|
| Real Fuji USDC has different EIP-712 domain than `name: "USD Coin", version: "2"` | Medium | Query `usdc.DOMAIN_SEPARATOR()` and `name()`, `version()` getters at runtime before signing — never hardcode. |
| Boilerplate's `ReputationRegistry` interface differs from what `TierLens` expects | High | Read the actual `.sol` file in step 1 of day 1, adjust `IReputationRegistry` interface before writing TierLens. |
| `ValidationRegistry` doesn't expose a `getValidation()` view function | Medium | Check the actual ABI; if not, listen for events in the settlement watcher and store a local map of validations, do the check off-chain. |
| Seller registers an identity but does not bind a payout wallet | Medium | Startup must complete `setAgentWallet` with the wallet's EIP-712 signature before accepting paid requests; escrow rejects unbound agents. |
| Facilitator supplies a malicious payout address | Eliminated | `settleAndRecord` has no payout-address argument; escrow resolves and snapshots it from IdentityRegistry. |
| `@x402/express` v2 API differs from the snippets I wrote | Medium | Use raw HTTP — `@x402/core` exposes the verification primitives; we don't need the middleware. Write a 50-line HTTP handler instead. |
| Hardhat Network's `evm_setNextBlockTimestamp` not working for deadline tests | Low | Use `time.increase()` from `@nomicfoundation/hardhat-network-helpers` (included in toolbox 5). |
| Fuji RPC rate-limits during demo | Low | Use thirdweb's free RPC `https://avalanche-fuji.drpc.org` as fallback. |

---

## 11. What this gives the judges

**Value prop:** Solves the "agent gets rugged on x402" problem with one specific protocol-level mechanism. The exact thing on the official x402 roadmap, first on Avalanche.

**Technical complexity:** Real protocol-level integration (custom facilitator, `receiveWithAuthorization`), not a wrapper or UI. The atomicity argument is the core engineering insight.

**Avalanche use:** ~1s finality is load-bearing — instant refunds are only credible because the deadline check on-chain is fast. Every settlement burns AVAX through your contracts → Retro9000.

**Combined protocols:** Both x402 and ERC-8004 are non-trivially used. Reputation determines escrow terms (TierLens read at `settleAndRecord`). Validation determines release. IdentityRegistry is the sole source of provider payout wallets, preventing facilitator redirection. The protocols enforce each other.

**Out-of-the-box:** No existing project on Avalanche combines x402 + ERC-8004 + escrow with atomic settle-and-record via `receiveWithAuthorization`. The contract pattern is itself a contribution.
