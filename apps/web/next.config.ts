import type { NextConfig } from 'next';

/**
 * Sent on every response (docs/security.md). The enforced CSP only holds what
 * cannot break the map: no framing, no plugins, no base or form hijack. The
 * full source list runs report-only first, because the map loads tiles, fonts
 * and a worker from several origins; enforce it once the console shows no
 * reports. HSTS is added by Vercel on its own domains.
 */
const SECURITY_HEADERS = [
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()' },
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'" },
  {
    key: 'Content-Security-Policy-Report-Only',
    value: [
      "default-src 'self'",
      // Next.js inlines its bootstrap scripts; nonces would make every page dynamic
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https://tiles.openfreemap.org",
      "font-src 'self' data:",
      "connect-src 'self' https://tiles.openfreemap.org https://*.supabase.co wss://*.supabase.co",
      "worker-src 'self' blob:",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "object-src 'none'",
      "form-action 'self'",
    ].join('; '),
  },
];

const config: NextConfig = {
  transpilePackages: ['@gbtt/shared'],
  // rail-lines.geojson is committed, so draw it unless a build turns it off
  env: { NEXT_PUBLIC_RAIL_LINES: process.env.NEXT_PUBLIC_RAIL_LINES ?? '1' },
  images: { unoptimized: true },
  poweredByHeader: false,
  devIndicators: false,
  async headers() {
    return [
      { source: '/:path*', headers: SECURITY_HEADERS },
      // Committed map geometry changes only with a deploy; let browsers keep it
      // for a day so a returning visitor does not fetch 1.5 MB again.
      { source: '/geo/:path*', headers: [{ key: 'Cache-Control', value: 'public, max-age=86400, stale-while-revalidate=604800' }] },
      {
        source: '/s',
        headers: [
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
          { key: 'Cache-Control', value: 'no-store' },
        ],
      },
    ];
  },
};

export default config;
