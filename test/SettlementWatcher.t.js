import { expect } from "chai";
import hardhat from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

import { createSettlementWatcher } from "../packages/settlement/watcher.js";
import {
  escrowTermsNonce,
  signReceiveAuthorization,
} from "./helpers.js";

const { ethers } = hardhat;

describe("Settlement watcher", function () {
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
    await token.mint(payer.address, 10_000_000n);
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
    await bindAgentWallet(identity, agentOwner, 1n, provider);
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

    const now = await time.latest();
    const paymentId = ethers.keccak256(ethers.toUtf8Bytes("watcher-payment"));
    const requestHash = ethers.keccak256(ethers.toUtf8Bytes("watcher-request"));
    const deadline = now + 7_200;
    const { authorization, signature } = await signReceiveAuthorization({
      token,
      signer: payer,
      to: await escrow.getAddress(),
      value: 1_000_000n,
      validAfter: now - 1,
      validBefore: now + 1_800,
      nonce: escrowTermsNonce({
        paymentId,
        providerAgentId: 1n,
        requestHash,
        deadline,
      }),
    });
    await escrow.connect(facilitator).settleAndRecord(
      authorization.from,
      authorization.value,
      authorization.validAfter,
      authorization.validBefore,
      authorization.nonce,
      signature.v,
      signature.r,
      signature.s,
      paymentId,
      1n,
      requestHash,
      deadline,
    );
    await validation
      .connect(agentOwner)
      .validationRequest(
        agentOwner.address,
        1n,
        "",
        requestHash,
      );
    await validation
      .connect(agentOwner)
      .validationResponse(
        requestHash,
        100,
        "",
        ethers.keccak256(ethers.toUtf8Bytes("delivered")),
        "assured-delivery",
      );

    const watcher = createSettlementWatcher({
      escrow,
      validation,
      signer: watcherSigner,
      fromBlock: deploymentReceipt.blockNumber,
    });

    return {
      escrow,
      token,
      provider,
      paymentId,
      watcher,
    };
  }

  it("waits for the snapshotted dispute window and then releases payment", async function () {
    const fixture = await deployFixture();

    await fixture.watcher.sync();
    expect(fixture.watcher.listPayments()).to.have.length(1);
    expect(fixture.watcher.listPayments()[0]).to.deep.include({
      status: "PENDING",
      lifecycle: "WAITING_DISPUTE_WINDOW",
      validationComplete: true,
      validationScore: 100,
    });

    await time.increase(3_601);
    await fixture.watcher.sync();

    const record = fixture.watcher.listPayments()[0];
    expect(record.status).to.equal("RELEASED");
    expect(record.releaseTransaction).to.match(/^0x[0-9a-f]{64}$/);
    expect((await fixture.escrow.payments(fixture.paymentId)).status).to.equal(
      2n,
    );
    expect(await fixture.token.balanceOf(fixture.provider.address)).to.equal(
      990_000n,
    );

    const response = await fixture.watcher.app.request("/payments");
    expect(response.status).to.equal(200);
    expect((await response.json()).payments[0].lifecycle).to.equal("RELEASED");
  });
});
