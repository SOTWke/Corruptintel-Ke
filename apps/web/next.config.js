/** @type {import('next').NextConfig} */
const apiBaseUrl =
  process.env.NEXT_PUBLIC_API_BASE_URL || process.env.API_BASE_URL ||
  (process.env.NODE_ENV === "production" ? undefined : "http://localhost:4000");

if (process.env.NODE_ENV === "production" && !apiBaseUrl) {
  throw new Error("Set NEXT_PUBLIC_API_BASE_URL to the deployed CorruptIntel API URL.");
}

const nextConfig = {
  reactStrictMode: true,
  env: {
    API_BASE_URL: apiBaseUrl,
    NEXT_PUBLIC_API_BASE_URL: apiBaseUrl,
  },
};

module.exports = nextConfig;
