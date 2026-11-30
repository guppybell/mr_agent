/** @type {import('next').NextConfig} */
const nextConfig = {
  // @mr-agent/shared ships TypeScript source; Next compiles it with the app.
  transpilePackages: ['@mr-agent/shared'],
  reactStrictMode: true,
};
export default nextConfig;
