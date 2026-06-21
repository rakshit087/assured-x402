import hardhat from "hardhat";

const { ethers } = hardhat;

const RECEIVE_WITH_AUTHORIZATION_TYPES = {
  ReceiveWithAuthorization: [
    { name: "from", type: "address" },
    { name: "to", type: "address" },
    { name: "value", type: "uint256" },
    { name: "validAfter", type: "uint256" },
    { name: "validBefore", type: "uint256" },
    { name: "nonce", type: "bytes32" },
  ],
};

export function escrowTermsNonce({
  paymentId,
  providerAgentId,
  requestHash,
  deadline,
}) {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["bytes32", "uint256", "bytes32", "uint40"],
      [paymentId, providerAgentId, requestHash, deadline],
    ),
  );
}

export async function signReceiveAuthorization({
  token,
  signer,
  from: fromOverride,
  to,
  value,
  validAfter,
  validBefore,
  nonce = ethers.hexlify(ethers.randomBytes(32)),
}) {
  const network = await ethers.provider.getNetwork();
  const from = fromOverride ?? (await signer.getAddress());
  const domain = {
    name: "USD Coin",
    version: "2",
    chainId: network.chainId,
    verifyingContract: await token.getAddress(),
  };
  const authorization = {
    from,
    to,
    value,
    validAfter,
    validBefore,
    nonce,
  };
  const signature = ethers.Signature.from(
    await signer.signTypedData(
      domain,
      RECEIVE_WITH_AUTHORIZATION_TYPES,
      authorization,
    ),
  );

  return {
    authorization,
    signature,
  };
}
