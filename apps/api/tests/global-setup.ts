import { seedDatabase } from '../src/db/seed.js';
import { queryClient } from '../src/db/index.js';

/**
 * Vitest global setup — runs ONCE before any test worker starts.
 *
 * Seeds the shared dev database a single time, eliminating the race between
 * parallel test files that each call seedDatabase() in their beforeAll: on a
 * fresh database two workers would both try to create Alice/Bob and one would
 * fail with CONFLICT. After this setup completes, every suite's own
 * seedDatabase() call short-circuits on the existing demo users (idempotent).
 */
export async function setup(): Promise<void> {
  await seedDatabase();
  await queryClient.end();
}