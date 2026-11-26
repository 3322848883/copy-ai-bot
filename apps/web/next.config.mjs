/** @type {import('next').NextConfig} */
// 前台同源反代：/v1/* 与 /api/events → 本地 API，避免 CORS 且让 httpOnly cookie 正常下发
const API_ORIGIN = process.env.API_ORIGIN || "http://127.0.0.1:8000";

const nextConfig = {
  async rewrites() {
    return [
      { source: "/v1/:path*", destination: `${API_ORIGIN}/v1/:path*` },
      { source: "/api/events", destination: `${API_ORIGIN}/api/events` },
    ];
  },
};

export default nextConfig;
