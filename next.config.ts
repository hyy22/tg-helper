import type { NextConfig } from 'next';
const config: NextConfig = {
  output: 'standalone',
  serverExternalPackages: ['better-sqlite3', 'teleproto'],
  poweredByHeader: false,
};
export default config;
