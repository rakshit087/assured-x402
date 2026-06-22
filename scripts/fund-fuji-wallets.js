import "dotenv/config";

import { JsonRpcProvider, Wallet, formatEther, parseEther } from "ethers";

const FUJI_CHAIN_ID = 43113n;
const MIN_DEPLOYER_BALANCE = parseEther("0.05");
const TARGET_BALANCES = {
  facilitator: parseEther("0.01"),
  seller: parseEther("0.01"),
  settlement: parseEther("0.01"),
  buyer: parseEther("0.005"),
};

function walletFromEnv(name, provider) {
  const privateKey = process.env[name];
  if (!privateKey) throw new Error(`${name} is required`);
  return new Wallet(privateKey, provider);
}

async function main() {
  const provider = new JsonRpcProvider(
    process.env.RPC_URL ??
      "https://api.avax-test.network/ext/bc/C/rpc",
  );
  const network = await provider.getNetwork();
  if (network.chainId !== FUJI_CHAIN_ID) {
    throw new Error(`Expected Fuji chain ID ${FUJI_CHAIN_ID}, got ${network.chainId}`);
  }

  const deployer = walletFromEnv("PRIVATE_KEY", provider);
  const wallets = {
    facilitator: walletFromEnv("FACILITATOR_PRIVATE_KEY", provider),
    seller: walletFromEnv("SELLER_PRIVATE_KEY", provider),
    settlement: walletFromEnv("SETTLEMENT_PRIVATE_KEY", provider),
    buyer: walletFromEnv("BUYER_PRIVATE_KEY", provider),
  };

  let required = 0n;
  const topUps = [];
  for (const [role, wallet] of Object.entries(wallets)) {
    const balance = await provider.getBalance(wallet.address);
    const amount = balance < TARGET_BALANCES[role]
      ? TARGET_BALANCES[role] - balance
      : 0n;
    required += amount;
    topUps.push({ role, wallet, balance, amount });
  }

  const deployerBalance = await provider.getBalance(deployer.address);
  if (deployerBalance < required + MIN_DEPLOYER_BALANCE) {
    throw new Error(
      `Deployer needs at least ${formatEther(required + MIN_DEPLOYER_BALANCE)} AVAX; ` +
        `current balance is ${formatEther(deployerBalance)} AVAX`,
    );
  }

  console.log(`Deployer: ${deployer.address} (${formatEther(deployerBalance)} AVAX)`);
  for (const { role, wallet, balance, amount } of topUps) {
    if (amount === 0n) {
      console.log(`${role}: ${wallet.address} already has ${formatEther(balance)} AVAX`);
      continue;
    }

    const transaction = await deployer.sendTransaction({
      to: wallet.address,
      value: amount,
    });
    await transaction.wait();
    console.log(
      `${role}: funded ${formatEther(amount)} AVAX at ${wallet.address} (${transaction.hash})`,
    );
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
