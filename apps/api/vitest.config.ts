import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // ADR-009 / test-infra: seed the shared dev database exactly once before
    // parallel workers start — see tests/global-setup.ts
    globalSetup: ['./tests/global-setup.ts'],
  },
});