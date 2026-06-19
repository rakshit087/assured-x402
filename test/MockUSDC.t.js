import { expect } from "chai";
import hardhat from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

import { signReceiveAuthorization } from "./helpers.js";

const { ethers } = hardhat;

describe("MockUSDC", function () {
  async function deployFixture() {
    const [deployer, payer, payee, relayer] = await ethers.getSigners();
    const token = await ethers.deployContract("MockUSDC");
    await token.waitForDeployment();
    await token.mint(payer.address, 100_000_000n);

    return { token, deployer, payer, payee, relayer };
  }

  async function createAuthorization(token, payer, payee, overrides = {}) {
    const now = await time.latest();

    return signReceiveAuthorization({
      token,
      signer: payer,
      to: payee.address,
      value: 1_000_000n,
      validAfter: now - 1,
      validBefore: now + 3_600,
      ...overrides,
    });
  }

  it("transfers funds when the payee submits a valid authorization", async function () {
    const { token, payer, payee } = await deployFixture();
    const { authorization, signature } = await createAuthorization(
      token,
      payer,
      payee,
    );

    const payerBalanceBefore = await token.balanceOf(payer.address);
    const payeeBalanceBefore = await token.balanceOf(payee.address);
    const transaction = token.connect(payee).receiveWithAuthorization(
      authorization.from,
      authorization.to,
      authorization.value,
      authorization.validAfter,
      authorization.validBefore,
      authorization.nonce,
      signature.v,
      signature.r,
      signature.s,
    );

    await expect(transaction)
      .to.emit(token, "AuthorizationUsed")
      .withArgs(payer.address, authorization.nonce);

    expect(
      await token.authorizationState(payer.address, authorization.nonce),
    ).to.equal(true);
    expect(await token.balanceOf(payer.address)).to.equal(
      payerBalanceBefore - authorization.value,
    );
    expect(await token.balanceOf(payee.address)).to.equal(
      payeeBalanceBefore + authorization.value,
    );
  });

  it("rejects submission by anyone other than the payee", async function () {
    const { token, payer, payee, relayer } = await deployFixture();
    const { authorization, signature } = await createAuthorization(
      token,
      payer,
      payee,
    );

    await expect(
      token.connect(relayer).receiveWithAuthorization(
        authorization.from,
        authorization.to,
        authorization.value,
        authorization.validAfter,
        authorization.validBefore,
        authorization.nonce,
        signature.v,
        signature.r,
        signature.s,
      ),
    ).to.be.revertedWithCustomError(token, "CallerNotPayee");
  });

  it("rejects replaying a used authorization", async function () {
    const { token, payer, payee } = await deployFixture();
    const { authorization, signature } = await createAuthorization(
      token,
      payer,
      payee,
    );
    const submit = () =>
      token.connect(payee).receiveWithAuthorization(
        authorization.from,
        authorization.to,
        authorization.value,
        authorization.validAfter,
        authorization.validBefore,
        authorization.nonce,
        signature.v,
        signature.r,
        signature.s,
      );

    await submit();
    await expect(submit()).to.be.revertedWithCustomError(
      token,
      "AuthorizationAlreadyUsed",
    );
  });

  it("enforces the authorization validity window", async function () {
    const { token, payer, payee } = await deployFixture();
    const now = await time.latest();
    const future = await createAuthorization(token, payer, payee, {
      validAfter: now + 100,
      validBefore: now + 1_000,
    });

    await expect(
      token.connect(payee).receiveWithAuthorization(
        future.authorization.from,
        future.authorization.to,
        future.authorization.value,
        future.authorization.validAfter,
        future.authorization.validBefore,
        future.authorization.nonce,
        future.signature.v,
        future.signature.r,
        future.signature.s,
      ),
    ).to.be.revertedWithCustomError(token, "AuthorizationNotYetValid");

    const expired = await createAuthorization(token, payer, payee, {
      validAfter: now - 1_000,
      validBefore: now,
    });

    await expect(
      token.connect(payee).receiveWithAuthorization(
        expired.authorization.from,
        expired.authorization.to,
        expired.authorization.value,
        expired.authorization.validAfter,
        expired.authorization.validBefore,
        expired.authorization.nonce,
        expired.signature.v,
        expired.signature.r,
        expired.signature.s,
      ),
    ).to.be.revertedWithCustomError(token, "AuthorizationExpired");
  });
});
