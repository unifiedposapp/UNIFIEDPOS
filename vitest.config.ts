import { defineConfig } from 'vitest/config';

// Root Vitest config. Tests live in each package's `test/` folder (outside
// `src/`) so they are excluded from the production `tsc` build.
export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.{ts,tsx}'],
    environment: 'node',
    globals: false,
    // The pure-function suites need no database; keep them fast and isolated.
    testTimeout: 10000,
    // Component / accessibility suites opt into jsdom with a
    // `// @vitest-environment jsdom` docblock; the default stays `node` so the
    // large pure-function surface keeps running without a DOM.
    // Some pure modules (fraud.ts, scheduler.ts) live in files that also import
    // the Prisma client, which constructs a PrismaClient at module load and
    // requires a datasource URL to be present. Provide a dummy fallback so those
    // files import cleanly; the pure functions never issue a query, and the
    // scheduler's best-effort JobRun write swallows the connection error. A real
    // DATABASE_URL from the environment always wins (used by the DB-gated suite).
    env: {
      DATABASE_URL:
        process.env.DATABASE_URL ||
        'postgresql://pos:pos@127.0.0.1:5432/pos_unit_test',
    },
    // Coverage is OPT-IN (`npm run test:coverage` → `vitest run --coverage`), so
    // a plain `npm test` never requires @vitest/coverage-v8 to be installed.
    // The gate is scoped to the money-critical pure modules that are unit-tested
    // today; widen `include` and ratchet the thresholds up as coverage grows.
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov', 'html'],
      reportsDirectory: './coverage',
      include: [
        'packages/web/src/services/escpos.ts',
        'packages/server/src/services/paymentProvider.ts',
        'packages/server/src/data/currencies.ts',
        'packages/server/src/services/crypto.ts',
        'packages/server/src/data/paymentMethods.ts',
        'packages/server/src/services/moneyMath.ts',
        'packages/server/src/services/email.ts',
        'packages/server/src/services/aiEngine.ts',
        'packages/server/src/services/barcodes.ts',
        'packages/server/src/services/tradingPatterns.ts',
        'packages/server/src/services/deliveryChannels.ts',
        'packages/server/src/data/taxProfiles.ts',
        'packages/server/src/data/complianceProfiles.ts',
        'packages/server/src/services/regionalGateways.ts',
        // Reliability and abuse-defense path: the arithmetic the published SLA
        // is measured against, and the telemetry that feeds it.
        'packages/server/src/services/slo.ts',
        'packages/server/src/services/sloPipeline.ts',
        'packages/server/src/services/observability.ts',
        'packages/server/src/services/ipRanges.ts',
        'packages/server/src/services/ipAnomaly.ts',
        'packages/server/src/services/adaptiveRate.ts',
        'packages/server/src/services/ipTelemetry.ts',
        // Inventory availability engine: the pure stock→sellability decision.
        'packages/server/src/services/inventoryAvailability.ts',
        'packages/web/src/api/rateControl.ts',
      ],
      // Levels sit just under the measured report (93.1 / 82.1 / 94.7 / 95.1) so
      // the gate fails on a coverage regression in the SLA-measurement path rather
      // than only on a wholesale deletion of its tests.
      thresholds: {
        statements: 88,
        branches: 77,
        functions: 90,
        lines: 90,
      },
    },
  },
});
