/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // ethers / @x402 do their own dynamic work and must not be webpack-bundled
  // into the server route handlers — keep them as runtime requires.
  serverExternalPackages: ["ethers", "@x402/core", "@x402/evm"],
};

export default nextConfig;
