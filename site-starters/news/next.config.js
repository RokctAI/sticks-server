const headers = [
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "SAMEORIGIN" },
];

export default {
  poweredByHeader: false,
  devIndicators: false,
  headers: async () => [{ source: "/:path*", headers }],
};
