import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';

const root = fileURLToPath(new URL('../..', import.meta.url));

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: root,
  turbopack: { root },
  poweredByHeader: false,
  // Keeps "next dev" from writing instructions for coding agents into the repository.
  agentRules: false,
  experimental: { agentUpgrade: false },
  devIndicators: false,
};
export default config;
