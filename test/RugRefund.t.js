import { expect } from "chai";
import hardhat from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

import {
  payForResource,
  submitFeedback,
  waitForRefund,
} from "../packages/buyer/client.js";
import { createFacilitatorApp } from "../packages/facilitator/app.js";
import { createSellerApp } from "../packages/seller/app.js";
import { createSettlementWatcher } from "../packages/settlement/watcher.js";

const { ethers } = hardhat;

const noSleep = () => Promise.resolve();

describe("Rug seller, refund, and reputation", function () {
  async function bindAgentWallet(identity, owner, agentId, wallet) {
    const network = await ethers.provider.getNetwork();
    const deadline = (await time.latest()) + 240;
    const signature = await wallet.signTypedData(
      {
        name: "ERC8004 Identity Registry",
        version: "1",
        chainId: network.chainId,
        verifyingContract: await identity.getAddress(),
      },
      {
        SetAgentWallet: [
          { name: "agentId", type: "uint256" },
          { name: "newWallet", type: "address" },
          { name: "deadline", type: "uint256" },
        ],
      },
      { agentId, newWallet: wallet.address, deadline },
    );
    await identity
      .connect(owner)
      .setAgentWallet(agentId, wallet.address, deadline, signature);
  }

  async function deployFixture() {
    const [deployer, payer, facilitator, provider, agentOwner, watcherSigner] =
      await ethers.getSigners();

    const token = await ethers.deployContract("MockUSDC");
    await token.waitForDeployment();
    await token.mint(payer.address, 100_000_000n);

    const identity = await ethers.deployContract("IdentityRegistry");
    await identity.waitForDeployment();
    const reputation = await ethers.deployContract("ReputationRegistry", [
      await identity.getAddress(),
    ]);
    await reputation.waitForDeployment();
    const validation = await ethers.deployContract("ValidationRegistry", [
      await identity.getAddress(),
    ]);
    await validation.waitForDeployment();
    const tierLens = await ethers.deployContract("ReputationTierLens", [
      await reputation.getAddress(),
    ]);
    await tierLens.waitForDeployment();

    await identity.connect(agentOwner)["register()"]();
    const providerAgentId = 1n;
    await bindAgentWallet(identity, agentOwner, providerAgentId, provider);

    const escrow = await ethers.deployContract("AssuredEscrow", [
      await token.getAddress(),
      await identity.getAddress(),
      await validation.getAddress(),
      await tierLens.getAddress(),
      deployer.address,
      100,
    ]);
    await escrow.waitForDeployment();
    const deploymentReceipt = await escrow.deploymentTransaction().wait();

    const chain = await ethers.provider.getNetwork();
    const network = `eip155:${chain.chainId}`;
    const facilitatorApp = createFacilitatorApp({
      escrow,
      token,
      signer: facilitator,
      network,
      chainId: chain.chainId,
    });
    const facilitatorFetch = (url, init) => {
      const parsed = new URL(url);
      return facilitatorApp.request(`${parsed.pathname}${parsed.search}`, init);
    };

    // Rug seller: createSellerApp with the default (no-op) submitValidation.
    const rugApp = createSellerApp({
      facilitatorUrl: "http://facilitator.test",
      network,
      asset: await token.getAddress(),
      escrowAddress: await escrow.getAddress(),
      providerAgentId,
      deliveryDeadlineSeconds: 60,
      serviceName: "assured-x402-rug-seller",
      resourceBaseUrl: "http://rug.test",
      fetchImpl: facilitatorFetch,
      now: () => time.latest(),
    });
    const rugFetch = (url, init) => {
      const parsed = new URL(url);
      return rugApp.request(`${parsed.pathname}${parsed.search}`, init);
    };

    return {
      deployer,
      payer,
      provider,
      agentOwner,
      watcherSigner,
      token,
      identity,
      reputation,
      validation,
      tierLens,
      escrow,
      chain,
      network,
      providerAgentId,
      rugFetch,
      deploymentReceipt,
    };
  }

  it("settles a rug payment, then refunds the payer after the deadline", async function () {
    const fx = await deployFixture();
    const escrowAddress = await fx.escrow.getAddress();
    const startBalance = await fx.token.balanceOf(fx.payer.address);

    const result = await payForResource({
      url: "http://rug.test/api/summarize?text=Quarterly%20results",
      signer: fx.payer,
      chainId: fx.chain.chainId,
      tokenAddress: await fx.token.getAddress(),
      expectedNetwork: fx.network,
      expectedEscrow: escrowAddress,
      fetchImpl: fx.rugFetch,
    });

    expect(result.paid).to.equal(true);
    // Rug seller never submits validation.
    expect(result.body.validationSubmitted).to.equal(false);
    const paymentId = result.body.paymentId;
    expect((await fx.escrow.payments(paymentId)).status).to.equal(1n); // PENDING
    expect(await fx.token.balanceOf(escrowAddress)).to.equal(1_000_000n);

    // No validation exists, so it cannot be released.
    expect(
      await fx.validation.isValidationComplete(result.body.requestHash),
    ).to.equal(false);

    await time.increase(61);
    const refund = await waitForRefund({
      escrow: fx.escrow,
      signer: fx.payer,
      paymentId,
      sleepImpl: noSleep,
    });

    expect(refund.refunded).to.equal(true);
    expect(refund.transaction).to.match(/^0x[0-9a-f]{64}$/);
    expect((await fx.escrow.payments(paymentId)).status).to.equal(3n); // REFUNDED
    expect(await fx.token.balanceOf(fx.payer.address)).to.equal(startBalance);
    expect(await fx.token.balanceOf(escrowAddress)).to.equal(0n);
  });

  it("refuses to refund when a passing validation exists", async function () {
    const fx = await deployFixture();
    const escrowAddress = await fx.escrow.getAddress();

    const result = await payForResource({
      url: "http://rug.test/api/summarize?text=Quarterly%20results",
      signer: fx.payer,
      chainId: fx.chain.chainId,
      tokenAddress: await fx.token.getAddress(),
      expectedNetwork: fx.network,
      expectedEscrow: escrowAddress,
      fetchImpl: fx.rugFetch,
    });
    const paymentId = result.body.paymentId;

    // A validator posts a passing result before the deadline lapses.
    await fx.validation
      .connect(fx.agentOwner)
      .validationRequest(fx.agentOwner.address, fx.providerAgentId, "", result.body.requestHash);
    await fx.validation
      .connect(fx.agentOwner)
      .validationResponse(
        result.body.requestHash,
        100,
        "",
        ethers.keccak256(ethers.toUtf8Bytes("delivered")),
        "assured-delivery",
      );

    await time.increase(61);
    await expect(
      fx.escrow.connect(fx.payer).claimRefund(paymentId),
    ).to.be.revertedWithCustomError(fx.escrow, "PassingValidationExists");
  });

  it("raises an agent's tier as positive feedback accumulates", async function () {
    const fx = await deployFixture();

    expect(await fx.tierLens.getTier(fx.providerAgentId)).to.equal(0n); // UNKNOWN

    for (let i = 0; i < 3; i += 1) {
      await submitFeedback({
        reputation: fx.reputation,
        signer: fx.payer,
        agentId: fx.providerAgentId,
        score: 100,
      });
    }
    expect(await fx.tierLens.getTier(fx.providerAgentId)).to.equal(1n); // STANDARD

    for (let i = 0; i < 7; i += 1) {
      await submitFeedback({
        reputation: fx.reputation,
        signer: fx.payer,
        agentId: fx.providerAgentId,
        score: 100,
      });
    }
    expect(await fx.tierLens.getTier(fx.providerAgentId)).to.equal(2n); // TRUSTED
  });

  it("reports agent-level data through the watcher /agents view", async function () {
    const fx = await deployFixture();
    const escrowAddress = await fx.escrow.getAddress();

    await payForResource({
      url: "http://rug.test/api/summarize?text=Quarterly%20results",
      signer: fx.payer,
      chainId: fx.chain.chainId,
      tokenAddress: await fx.token.getAddress(),
      expectedNetwork: fx.network,
      expectedEscrow: escrowAddress,
      fetchImpl: fx.rugFetch,
    });
    await submitFeedback({
      reputation: fx.reputation,
      signer: fx.payer,
      agentId: fx.providerAgentId,
      score: 90,
    });

    const watcher = createSettlementWatcher({
      escrow: fx.escrow,
      validation: fx.validation,
      signer: fx.watcherSigner,
      identity: fx.identity,
      tierLens: fx.tierLens,
      reputation: fx.reputation,
      network: "localhost",
      chainId: fx.chain.chainId,
      fromBlock: fx.deploymentReceipt.blockNumber,
    });

    await watcher.sync();
    const agents = await watcher.buildAgents();
    expect(agents).to.have.length(1);
    const agent = agents[0];
    expect(agent.providerAgentId).to.equal("1");
    expect(agent.wallet).to.equal(fx.provider.address);
    expect(agent.tier).to.equal("UNKNOWN");
    expect(agent.reputation.feedbackCount).to.equal(1);
    expect(agent.reputation.averageScore).to.equal(90);
    expect(agent.totals.count).to.equal(1);
    expect(agent.totals.byStatus.PENDING).to.equal(1);

    const response = await watcher.app.request("/agents");
    expect(response.status).to.equal(200);
    const body = await response.json();
    expect(body.sync.network).to.equal("localhost");
    expect(body.agents[0].providerAgentId).to.equal("1");
  });
});
