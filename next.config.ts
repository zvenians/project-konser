import type { NextConfig } from "next";

const development = process.env.NODE_ENV === "development";
// Next hydration needs inline scripts; Motion also writes inline styles.
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${development ? " 'unsafe-eval'" : ""}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://*.public.blob.vercel-storage.com",
  "font-src 'self'",
  `connect-src 'self'${development ? " ws: wss:" : ""}`,
  "frame-src https://www.youtube-nocookie.com https://www.youtube.com https://*.cloudflarestream.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  ...(!development ? ["upgrade-insecure-requests"] : []),
].join("; ");

const config: NextConfig = {
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "Content-Security-Policy", value: csp },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "no-referrer" },
      ],
    }, ...["account", "admin", "login", "checkout", "orders", "donations", "donation-received", "tickets", "claim-ticket", "livestream", "api"].map((route) => ({
      source: `/${route}/:path*`,
      headers: [{ key: "X-Robots-Tag", value: "noindex, nofollow" }],
    }))];
  },
  experimental: {
    serverActions: { bodySizeLimit: "5mb" },
  },
};
export default config;
