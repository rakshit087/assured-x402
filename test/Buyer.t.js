import { expect } from "chai";
import hardhat from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

import { payForResource } from "../packages/buyer/client.js";
import { createFacilitatorApp } from "../packages/facilitator/app.js";
import { createHonestSellerApp } from "../packages/seller/app.js";

const { ethers } = hardhat;

describe("Assured x402 buyer", function () {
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
      {
        agentId,
        newWallet: wallet.address,
        deadline,
      },
    );

    await identity
      .connect(owner)
      .setAgentWallet(agentId, wallet.address, deadline, signature);
  }

  async function deployFixture() {
    const [deployer, payer, facilitator, provider, agentOwner] =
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
    const sellerApp = createHonestSellerApp({
      facilitatorUrl: "http://facilitator.test",
      network,
      asset: await token.getAddress(),
      escrowAddress: await escrow.getAddress(),
      providerAgentId,
      resourceBaseUrl: "http://seller.test",
      fetchImpl: facilitatorFetch,
      now: () => time.latest(),
    });
    const sellerFetch = (url, init) => {
      const parsed = new URL(url);
      return sellerApp.request(`${parsed.pathname}${parsed.search}`, init);
    };

    return {
      payer,
      token,
      escrow,
      chain,
      network,
      sellerFetch,
    };
  }

  it("discovers, signs, retries, and records a real escrow payment", async function () {
    const fixture = await deployFixture();
    const escrowAddress = await fixture.escrow.getAddress();
    const initialPayerBalance = await fixture.token.balanceOf(
      fixture.payer.address,
    );

    const result = await payForResource({
      url: "http://seller.test/api/summarize?text=Quarterly%20results",
      signer: fixture.payer,
      chainId: fixture.chain.chainId,
      tokenAddress: await fixture.token.getAddress(),
      expectedNetwork: fixture.network,
      expectedEscrow: escrowAddress,
      fetchImpl: fixture.sellerFetch,
    });

    expect(result.paid).to.equal(true);
    expect(result.response.status).to.equal(200);
    expect(result.body).to.include.keys("summary", "paymentId", "requestHash");
    expect(result.paymentResponse).to.deep.include({
      success: true,
      payer: fixture.payer.address,
      network: fixture.network,
      amount: "1000000",
    });

    const payment = await fixture.escrow.payments(result.body.paymentId);
    expect(payment.payer).to.equal(fixture.payer.address);
    expect(payment.amount).to.equal(1_000_000n);
    expect(payment.requestHash).to.equal(result.body.requestHash);
    expect(payment.status).to.equal(1n);
    expect(await fixture.token.balanceOf(escrowAddress)).to.equal(1_000_000n);
    expect(await fixture.token.balanceOf(fixture.payer.address)).to.equal(
      initialPayerBalance - 1_000_000n,
    );
  });

  it("refuses a quote that points to a different recipient", async function () {
    const fixture = await deployFixture();

    await expect(
      payForResource({
        url: "http://seller.test/api/summarize",
        signer: fixture.payer,
        chainId: fixture.chain.chainId,
        tokenAddress: await fixture.token.getAddress(),
        expectedNetwork: fixture.network,
        expectedEscrow: ethers.ZeroAddress,
        fetchImpl: fixture.sellerFetch,
      }),
    ).to.be.rejectedWith("seller did not offer a supported escrow payment");
  });
});
