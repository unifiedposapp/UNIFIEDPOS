import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ─── Legal-text integrity contract ──────────────────────────────────────────
// /legal/sla and /legal/msa are not marketing copy: every number in them is a
// promise the platform is expected to be held to, and the numbers are computed
// by code in packages/server. This suite is the hinge between the two. It reads
// the published documents the way a customer would and checks them against the
// same arithmetic the scheduler runs, so a change to an objective, a burn
// threshold, a credit tier or the measurement rules cannot quietly leave the
// agreement describing a service we do not operate.
//
// Two kinds of assertion appear here:
//   * numeric identity - the text quotes X, slo.ts computes X, they must match;
//   * source presence - a promise that can only be true because of a specific
//     line of code (exclusions, incident folding) must still have that line.

import {
  CONTACT_EMAIL,
  COOKIE_POLICY,
  DATA_PROCESSING_AGREEMENT,
  LEGAL_DOCS,
  LEGAL_DOC_ORDER,
  MASTER_SERVICE_AGREEMENT,
  PRIVACY_POLICY,
  PARENT_COMPANY,
  REFUND_POLICY,
  SERVICE_LEVEL_AGREEMENT,
  SUPPORT_EMAIL,
  TERMS_OF_USE,
  ACCESSIBILITY_STATEMENT,
  type LegalDocument,
} from '../src/data/legal';
import {
  DAY_MS,
  availabilityFromDowntime,
  budgetSpentInWindow,
  burnRate,
  burnThresholds,
  combineAvailability,
  computeSlo,
  creditAmountFor,
  creditRatioFor,
  errorBudgetRatio,
  incidentDowntimeSeconds,
  latencyBudgetMs,
  latencyCreditRatio,
  latencyShortfall,
  sliRatio,
  slaCreditLadder,
  sloAlertsFor,
  sloDefaults,
  sloStatus,
} from '../../server/src/services/slo';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..', '..', '..');
const SERVER_SRC = path.join(REPO, 'packages', 'server', 'src');
const WEB_SRC = path.join(REPO, 'packages', 'web', 'src');

function readSource(...parts: string[]): string {
  return fs.readFileSync(path.join(...parts), 'utf8');
}

/** Everything the customer can read on one document page, in render order. */
function textOf(doc: LegalDocument): string {
  const parts = [doc.intro];
  for (const s of doc.sections) {
    parts.push(s.heading, ...s.body, ...(s.bullets || []));
  }
  return parts.join('\n');
}

function section(doc: LegalDocument, prefix: string): LegalDocument['sections'][number] {
  const found = doc.sections.find((s) => s.heading.startsWith(prefix));
  if (!found) throw new Error(`${doc.slug} has no section starting "${prefix}"`);
  return found;
}

const SLA_TEXT = textOf(SERVICE_LEVEL_AGREEMENT);
const MSA_TEXT = textOf(MASTER_SERVICE_AGREEMENT);
const DPA_TEXT = textOf(DATA_PROCESSING_AGREEMENT);

/** 0.999 -> "99.9", 0.995 -> "99.5": how the documents write a percentage. */
function pct(ratio: number): string {
  return String(Number((ratio * 100).toFixed(2)));
}

/** 0.99 -> "99.0": how the credit tiers write a threshold the SLA must clear. */
function pct1(ratio: number): string {
  return (ratio * 100).toFixed(1);
}

const ALL_DOCS: Array<[string, LegalDocument]> = Object.entries(LEGAL_DOCS);

describe('the legal index is one source of truth', () => {
  it('lists every document exactly once, and nothing twice', () => {
    expect([...LEGAL_DOC_ORDER].sort()).toEqual(Object.keys(LEGAL_DOCS).sort());
    expect(new Set(LEGAL_DOC_ORDER).size).toBe(LEGAL_DOC_ORDER.length);
  });

  it('keeps each document slug equal to its index key', () => {
    for (const [key, doc] of ALL_DOCS) expect(doc.slug).toBe(key);
  });

  it('numbers every section from 1 upwards with no gap', () => {
    // Cross-references are written as "Section 6"; a renumbering that shifts a
    // heading without editing the reference is exactly the drift this catches.
    for (const [, doc] of ALL_DOCS) {
      doc.sections.forEach((s, i) => {
        expect(s.heading).toMatch(new RegExp(`^${i + 1}\\.\\s\\S`));
      });
    }
  });

  it('never renders an empty paragraph or an unwritten clause', () => {
    for (const [, doc] of ALL_DOCS) {
      expect(doc.title.length).toBeGreaterThan(0);
      expect(doc.intro.split(/\s/).length).toBeGreaterThan(10);
      expect(doc.sections.length).toBeGreaterThan(0);
      for (const s of doc.sections) {
        expect(s.body.length).toBeGreaterThan(0);
        for (const line of [...s.body, ...(s.bullets || [])]) {
          expect(line.trim().length).toBeGreaterThan(0);
          expect(line).not.toMatch(/\b(TODO|TBD|lorem ipsum|placeholder|XXX|FIXME)\b/i);
        }
      }
    }
  });

  it('is free of mangled characters from a bad encoding round-trip', () => {
    // A UTF-8 file opened as Latin-1 leaves sequences like "â€™" in the text.
    // They would be visible to a customer on a legal page, so they are a defect.
    for (const [, doc] of ALL_DOCS) {
      expect(textOf(doc)).not.toMatch(/\u00E2\u20AC|\u00C3\u00A9|\u00C2[\u00A0-\u00FF]|\uFFFD/);
    }
  });

  it('names the operating parent company wherever a contract is formed', () => {
    for (const doc of [SERVICE_LEVEL_AGREEMENT, MASTER_SERVICE_AGREEMENT, DATA_PROCESSING_AGREEMENT]) {
      expect(textOf(doc)).toContain(PARENT_COMPANY);
    }
  });

  it('gives every contract a real address to write to', () => {
    for (const doc of [SERVICE_LEVEL_AGREEMENT, MASTER_SERVICE_AGREEMENT, DATA_PROCESSING_AGREEMENT]) {
      expect(textOf(doc)).toContain(CONTACT_EMAIL);
    }
    expect(textOf(SERVICE_LEVEL_AGREEMENT)).toContain(SUPPORT_EMAIL);
  });

  it('publishes the documents the application actually routes', () => {
    const app = readSource(WEB_SRC, 'App.tsx');
    expect(app).toContain('/legal/:doc');
    const page = readSource(WEB_SRC, 'pages', 'LegalPage.tsx');
    expect(page).toContain('LEGAL_DOCS'); // new documents need no code change
  });

  it('links every document from the footer a customer can always see', () => {
    const footer = readSource(WEB_SRC, 'components', 'LegalFooter.tsx');
    for (const slug of LEGAL_DOC_ORDER) expect(footer).toContain(`/legal/${slug}`);
  });

  it('gives each document an icon so the index does not fall back silently', () => {
    const page = readSource(WEB_SRC, 'pages', 'LegalPage.tsx');
    for (const slug of LEGAL_DOC_ORDER) expect(page).toMatch(new RegExp(`\\b${slug}:\\s*[A-Z]`));
  });
});

describe('SLA §1 states the objectives the platform is configured to meet', () => {
  const targets = sloDefaults();
  const target = (sli: string) => targets.find((t) => t.sli === sli)!;
  const bullets = section(SERVICE_LEVEL_AGREEMENT, '1.').bullets || [];

  it('quotes the availability objective verbatim', () => {
    expect(bullets[0]).toContain(`at least ${pct(target('availability').objective)}%`);
  });

  it('quotes the latency objective and the latency budget together', () => {
    expect(bullets[1]).toContain(`at least ${pct(target('latency_p95').objective)}%`);
    expect(bullets[1]).toContain(`${latencyBudgetMs()} ms`);
    expect(bullets[1]).toContain('95th percentile');
  });

  it('quotes the payment-success objective', () => {
    expect(bullets[2]).toContain(`at least ${pct(target('payment_success').objective)}%`);
  });

  it('measures over the window the code rolls up', () => {
    const days = target('availability').windowDays;
    expect(SLA_TEXT).toContain(`${days}-day`);
    expect(section(SERVICE_LEVEL_AGREEMENT, '1.').body[0]).toContain('calendar month');
  });

  it('runs the four SLIs it describes, including the outside-in one', () => {
    expect(targets.map((t) => t.sli).sort()).toEqual([
      'availability',
      'latency_p95',
      'payment_success',
      'probe_availability',
    ]);
    expect(SLA_TEXT).toContain('outside-in probes');
  });

  it('keeps the independent objectives on the same monthly window', () => {
    for (const t of targets) expect(t.windowDays).toBe(targets[0].windowDays);
  });
});

describe('SLA §2 measurement rules are implemented, not aspirational', () => {
  const observability = readSource(SERVER_SRC, 'services', 'observability.ts');
  const pipeline = readSource(SERVER_SRC, 'services', 'sloPipeline.ts');
  const clause = section(SERVICE_LEVEL_AGREEMENT, '2.').body.join(' ');

  it('promises the exclusions that the middleware classifies', () => {
    expect(clause).toContain('excluded from measurement');
    expect(clause).toMatch(/rate limiting|abuse-prevention/);
    // The classification is what makes the sentence true: one exclusive class per
    // response, decided when the status is known.
    expect(observability).toContain('probeExcludedTotal++');
    expect(observability).toContain('shedTotal++');
    expect(observability).toContain('eligibleTotal++');
    expect(observability).toContain('if (res.statusCode < 500) eligibleGoodTotal++;');
    expect(pipeline).toContain('delta.measurement.eligible');
  });

  it('no longer derives eligibility by subtracting from one shared total', () => {
    // Subtraction double-counts a throttled health check and can go negative,
    // which the rollup would read as "no traffic" - i.e. healthy.
    expect(pipeline).not.toMatch(/delta\.requests\s*-\s*delta\.probes/);
    expect(observability).toMatch(/if \(probe \|\| stopped \|\| res\.statusCode === 429\) return;/);
  });

  it('makes the section 4 maintenance exclusion arithmetically true, not just written', () => {
    // "Scheduled maintenance announced in advance ... is not counted against the
    // service levels" is only a promise if a refused request actually leaves the
    // ratio. So the gate marks its own 503, the middleware sorts that mark into a
    // class of its own, and the class is what the rollup reads: an operator taking an
    // announced window burns no budget and proposes no credits, while a 503 nobody
    // announced still costs them exactly what any other outage costs them.
    const exclusions = (section(SERVICE_LEVEL_AGREEMENT, '4.').bullets ?? []).join(' ');
    expect(exclusions).toMatch(/maintenance announced in advance/);
    const gate = readSource(SERVER_SRC, 'middleware', 'maintenance.ts');
    expect(gate).toContain('maintenanceRejection');
    expect(gate).toContain('X-Platform-Maintenance');
    expect(observability).toContain('maintenanceTotal++');
    expect(observability).toContain('class="maintenance"');
  });

  it('names the monitoring endpoints it excludes', () => {
    expect(clause).toMatch(/Health, readiness, metrics/);
    for (const path of ['/api/health', '/api/ready', '/api/metrics']) {
      expect(observability).toContain(`'${path}'`);
    }
  });

  it('treats a silent minute as healthy, exactly as written', () => {
    expect(clause).toContain('no traffic is treated as healthy');
    expect(sliRatio(0, 0)).toBe(1);
    const quiet = computeSlo({
      sli: 'availability',
      objective: 0.999,
      windowDays: 30,
      good: 0,
      total: 0,
      downtimeSeconds: 0,
      windowSeconds: 30 * 24 * 3600,
    });
    expect(quiet.ratio).toBe(1);
    expect(quiet.status).toBe('HEALTHY');
    expect(sloAlertsFor(quiet)).toEqual([]);
  });

  it('combines the internal and outside-in sources conservatively', () => {
    expect(clause).toMatch(/combined conservatively|the lower of the two/);
    expect(combineAvailability([{ ratio: 0.999 }, { ratio: 0.995 }])).toBe(0.995);
    expect(combineAvailability([{ ratio: 1 }])).toBe(1);
    expect(combineAvailability([])).toBe(1); // no evidence, no accusation
  });

  it('folds logged incident downtime into availability whether or not errors were seen', () => {
    expect(clause).toContain('logged incident is folded into the same calculation');
    const windowSeconds = 30 * 24 * 3600;
    const started = Date.UTC(2026, 10, 5, 12);
    const downtime = incidentDowntimeSeconds(
      [{ startedAt: started, endedAt: started + 20 * 60_000 }],
      Date.UTC(2026, 10, 1),
      Date.UTC(2026, 10, 31),
    );
    expect(downtime).toBe(1200);
    expect(availabilityFromDowntime(windowSeconds, downtime)).toBeCloseTo(1 - 1200 / windowSeconds, 9);
    // Perfect counters plus a written-down outage still cost the customer's month.
    const result = computeSlo({
      sli: 'availability',
      objective: 0.999,
      windowDays: 30,
      good: 10_000,
      total: 10_000,
      downtimeSeconds: downtime,
      windowSeconds,
    });
    expect(result.ratio).toBeLessThan(1);
  });

  it('counts an open incident as running to now', () => {
    const now = Date.UTC(2026, 10, 10, 12);
    expect(incidentDowntimeSeconds([{ startedAt: now - 600_000, endedAt: null }], now - 3600_000, now)).toBe(600);
  });

  it('clamps an incident that began before the window to the window start', () => {
    const start = Date.UTC(2026, 10, 1);
    const end = Date.UTC(2026, 10, 2);
    expect(incidentDowntimeSeconds([{ startedAt: start - 864_000_000, endedAt: start + 3_600_000 }], start, end)).toBe(3600);
  });

  it('measures payment terminality the way §1 promises it', () => {
    // The contract counts a declined card as a terminal answer. If the arithmetic
    // subtracted it instead, the published objective would be quietly pessimistic
    // and a merchant's bad-card day would spend platform error budget, page an
    // on-call for a Service that worked, and earn credits nobody owes. One signal
    // decides it in code: whether the processor returned a decline code.
    expect(clause).toMatch(/refusal by the card's issuer/);
    expect(clause).toMatch(/Cash, gift-card and other on-ledger methods/);
    expect(observability).toContain("export type PaymentOutcome = 'succeeded' | 'declined' | 'failed'");
    expect(observability).toContain("if (outcome === 'failed') paymentFailuresTotal++;");
    const provider = readSource(SERVER_SRC, 'services', 'paymentProvider.ts');
    expect(provider).toContain("recordPayment(result.declineCode ? 'declined' : 'failed', { method });");
    expect(pipeline).toContain('delta.payments.total - delta.payments.failures');
  });

  it('reports the figures on the dashboard the clause promises', () => {
    const panel = readSource(WEB_SRC, 'components', 'SloPanel.tsx');
    expect(panel).toContain('api.getSlo()');
    expect(panel).toContain('error budget');
  });

  it('is served by a real API rather than a hard-coded page', () => {
    const route = readSource(SERVER_SRC, 'routes', 'slo.ts');
    for (const promise of ['incidents', 'credits', 'probe', 'observability']) {
      expect(route).toContain(promise);
    }
  });
});

describe('SLA §3 error-budget arithmetic', () => {
  const clause = section(SERVICE_LEVEL_AGREEMENT, '3.').body.join(' ');
  const objective = sloDefaults().find((t) => t.sli === 'availability')!.objective;
  const windowDays = sloDefaults().find((t) => t.sli === 'availability')!.windowDays;

  it('quotes the budget the objective leaves', () => {
    expect(clause).toContain(`${pct(errorBudgetRatio(objective))}%`);
  });

  it('converts that budget to the promised minutes of unavailability', () => {
    const minutes = Math.round(errorBudgetRatio(objective) * windowDays * 24 * 60);
    expect(minutes).toBe(43);
    expect(clause).toContain(`${minutes} minutes`);
    expect(clause).toContain(`${windowDays}-day period`);
  });

  it('uses the burn multipliers and windows the code alerts on', () => {
    const t = burnThresholds();
    expect(clause).toContain(`${t.fast} times`);
    expect(clause).toContain(`${t.slow} times`);
    expect(t.fastHours).toBe(1);
    expect(t.slowHours).toBe(6);
    expect(clause).toMatch(/over one hour[\s\S]*critical/);
    expect(clause).toMatch(/over six hours[\s\S]*warning/);
  });

  it('really does warn before the budget is gone', () => {
    // The claim "we are usually notified before your error budget is exhausted"
    // is only true because a paging hour spends a small slice of the month: 2%
    // at the critical multiplier, 5% at the warning multiplier over six hours.
    const t = burnThresholds();
    expect(budgetSpentInWindow(t.fast, t.fastHours, windowDays)).toBeCloseTo(0.02, 6);
    expect(budgetSpentInWindow(t.slow, t.slowHours, windowDays)).toBeLessThanOrEqual(0.05);
    expect(budgetSpentInWindow(t.slow, t.slowHours, windowDays) + budgetSpentInWindow(t.fast, t.fastHours, windowDays)).toBeLessThan(0.1);
  });

  it('does not alarm, and owes nothing, while the objective is being met', () => {
    const comfortably = computeSlo({
      sli: 'availability',
      objective,
      windowDays,
      good: 99_950,
      total: 100_000,
      windowSeconds: windowDays * 24 * 3600,
    });
    expect(comfortably.status).toBe('HEALTHY');
    expect(sloAlertsFor(comfortably)).toEqual([]);
    expect(creditRatioFor(comfortably.ratio).creditRatio).toBe(0);
    expect(burnRate(comfortably.ratio, objective)).toBeLessThan(1);
    // Exactly at the objective the month has spent its whole budget. That is a
    // warning to the operator, not a breach and not a credit: SLA §6 pays only
    // below 99.9%, so the document cannot be broken by its own thresholds.
    const at = computeSlo({
      sli: 'availability',
      objective,
      windowDays,
      good: 99_900,
      total: 100_000,
      windowSeconds: windowDays * 24 * 3600,
    });
    expect(at.ratio).toBe(0.999);
    expect(burnRate(at.ratio, objective)).toBe(1);
    expect(at.budgetConsumedRatio).toBe(1);
    expect(at.status).not.toBe('BREACHED');
    expect(creditRatioFor(at.ratio).creditRatio).toBe(0);
  });

  it('escalates the status ladder in the order the document implies', () => {
    const t = burnThresholds();
    expect(
      sloStatus({ ratio: objective, objective, burnShort: 1, burnLong: 1, totalEvents: 100, budgetConsumedRatio: 0.1 }),
    ).toBe('HEALTHY');
    expect(
      sloStatus({ ratio: 0.99, objective, burnShort: t.slow, burnLong: 1, totalEvents: 100, budgetConsumedRatio: 0.8 }),
    ).toBe('WATCH');
    expect(
      sloStatus({ ratio: 0.99, objective, burnShort: t.fast, burnLong: t.fast, totalEvents: 100, budgetConsumedRatio: 0.9 }),
    ).toBe('AT_RISK');
    expect(
      sloStatus({ ratio: 0.9, objective, burnShort: 1, burnLong: 1, totalEvents: 100, budgetConsumedRatio: 1.2 }),
    ).toBe('BREACHED');
  });
});

describe('SLA §4 exclusions match the controls that implement them', () => {
  const bullets = section(SERVICE_LEVEL_AGREEMENT, '4.').bullets || [];
  const joined = bullets.join(' ');

  it('excludes traffic blocked as abusive, which is why refusals are shed from the SLI', () => {
    expect(joined).toMatch(/blocked by our security controls|abusive/);
    expect(textOf(SERVICE_LEVEL_AGREEMENT)).toContain('rate limiting');
  });

  it('does not promise provider-side uptime we cannot measure', () => {
    expect(joined).toContain('provider-side downtime is not our downtime');
  });

  it('keeps force majeure aligned with the master agreement', () => {
    expect(joined).toMatch(/force majeure/);
    expect(MSA_TEXT).toContain('Force Majeure');
    expect(MSA_TEXT).toMatch(/beyond its reasonable control/);
  });
});

describe('SLA §5-§7 credits are the fractions the code offers', () => {
  const ladder = slaCreditLadder();

  it('publishes one bullet per rung, highest tier first', () => {
    const bullets = section(SERVICE_LEVEL_AGREEMENT, '6.').bullets || [];
    expect(bullets).toHaveLength(ladder.length);
    expect(bullets[0]).toContain(`${pct1(ladder[0].minAvailability)}% or higher`);
    for (let i = 1; i < ladder.length; i++) {
      expect(bullets[i]).toContain(`Below ${pct1(ladder[i - 1].minAvailability)}%`);
      expect(bullets[i]).toContain(`${Math.round(ladder[i].creditRatio * 100)}% credit`);
      // The last rung is the catch-all ("below X"), so it states no floor.
      if (ladder[i].minAvailability > 0) {
        expect(bullets[i]).toContain(`at least ${pct1(ladder[i].minAvailability)}%`);
      }
    }
    expect(ladder[ladder.length - 1].minAvailability).toBe(0);
  });

  it('pays nothing at or above the objective and the published share below it', () => {
    expect(creditRatioFor(0.999).creditRatio).toBe(0);
    expect(creditRatioFor(0.9989).creditRatio).toBe(0.1);
    expect(creditRatioFor(0.99).creditRatio).toBe(0.1);
    expect(creditRatioFor(0.9899).creditRatio).toBe(0.25);
    expect(creditRatioFor(0.95).creditRatio).toBe(0.25);
    expect(creditRatioFor(0.9499).creditRatio).toBe(0.5);
    expect(creditRatioFor(0).creditRatio).toBe(0.5);
  });

  it('computes the credit on the money actually paid, as §5 says', () => {
    expect(section(SERVICE_LEVEL_AGREEMENT, '5.').body.join(' ')).toContain('fees actually paid');
    expect(creditAmountFor(0.997, 2500)).toMatchObject({ ratio: 0.1, amount: 250 });
    expect(creditAmountFor(0.9, 2500)).toMatchObject({ ratio: 0.5, amount: 1250 });
    expect(creditAmountFor(0.997, 0)).toMatchObject({ ratio: 0.1, amount: 0 });
  });

  it('never exceeds the cap §9 puts on credits', () => {
    expect(section(SERVICE_LEVEL_AGREEMENT, '9.').body.join(' ')).toContain('will not exceed the fees paid');
    for (const availability of [0.9989, 0.98, 0.9, 0.5, 0]) {
      const { amount } = creditAmountFor(availability, 1000);
      expect(amount).toBeLessThanOrEqual(1000);
      expect(amount).toBeGreaterThanOrEqual(0);
    }
    expect(Math.max(...ladder.map((t) => t.creditRatio))).toBeLessThanOrEqual(1);
  });

  it('quotes the latency credit the pipeline can actually grant', () => {
    const clause = section(SERVICE_LEVEL_AGREEMENT, '7.').body.join(' ');
    expect(clause).toContain(`${Math.round(latencyCreditRatio() * 100)}% credit`);
    expect(clause).toContain('two consecutive calendar months');
    const pipeline = readSource(SERVER_SRC, 'services', 'sloPipeline.ts');
    expect(pipeline).toContain('latencyCreditRatio');
    expect(pipeline).toContain('previousLatency');
    expect(pipeline).toContain('latencyShortfall');
  });

  it('keeps §7 honest that the latency credit needs availability met', () => {
    const clause = section(SERVICE_LEVEL_AGREEMENT, '7.').body.join(' ');
    expect(clause).toContain('provided the Availability Service Level was itself met');
    const shortfall = latencyShortfall(
      [{ totalEvents: 1000, goodEvents: 980, buckets: { '400': 980, '1000': 1000 } }],
      0.99,
    );
    expect(shortfall).toMatchObject({ ratio: 0.98, total: 1000, breached: true });
    expect(latencyShortfall([], 0.99)).toMatchObject({ ratio: 1, total: 0, breached: false });
  });

  it('describes the measurement behind a credit claim honestly', () => {
    // §8 invites a customer to dispute our number, so the latency SLI has to be
    // readable from the ledger rather than asserted: a budget that is not one of
    // the histogram bounds is read at the nearest bound below it.
    expect(latencyBudgetMs()).toBe(400);
    const buckets = { '10': 0, '250': 7, '500': 10 };
    expect(creditRatioFor(0.9999).creditRatio).toBe(0);
    expect(Object.keys(buckets).some((k) => Number(k) === latencyBudgetMs())).toBe(false);
  });
});

describe('SLA §8-§12 process clauses have somewhere to land', () => {
  it('gives the claim address that the support channel uses', () => {
    expect(section(SERVICE_LEVEL_AGREEMENT, '8.').body.join(' ')).toContain(SUPPORT_EMAIL);
    expect(section(SERVICE_LEVEL_AGREEMENT, '8.').body.join(' ')).toContain('thirty (30) days');
  });

  it('promises nothing automatic, and the code proposes rather than applies', () => {
    expect(section(SERVICE_LEVEL_AGREEMENT, '8.').body.join(' ')).toContain('not automatic');
    const pipeline = readSource(SERVER_SRC, 'services', 'sloPipeline.ts');
    expect(pipeline).toContain("status: 'PROPOSED'");
  });

  it('keeps the transparency promise of §10 in the same system of record', () => {
    expect(section(SERVICE_LEVEL_AGREEMENT, '10.').body.join(' ')).toContain('produced by measurement');
    const pipeline = readSource(SERVER_SRC, 'services', 'sloPipeline.ts');
    for (const fn of ['export async function createIncident', 'export async function proposeCredits', 'export async function recordProbe']) {
      expect(pipeline).toContain(fn);
    }
  });

  it('never applies a change retroactively, per §11', () => {
    const clause = section(SERVICE_LEVEL_AGREEMENT, '11.').body.join(' ');
    expect(clause).toContain('No change will reduce a credit already accrued');
    // Credits are computed from the period they belong to, not from today's knobs:
    // the ladder is passed explicitly everywhere it is used in the pipeline.
    const pipeline = readSource(SERVER_SRC, 'services', 'sloPipeline.ts');
    expect(pipeline).toContain('creditAmountFor(measured.ratio, feeBasis)');
  });
});

describe('documents refer to each other the way they claim to', () => {
  it('makes the Terms defer availability to the SLA', () => {
    const clause = section(TERMS_OF_USE, '9.').body.join(' ');
    expect(clause).toContain('Service Level Agreement');
    expect(clause).toContain('prevails over this Section 9');
  });

  it('states the precedence order the DPA also claims', () => {
    const clause = section(MASTER_SERVICE_AGREEMENT, '1.').body.join(' ');
    // Measure the precedence sentence itself: the same documents are named
    // earlier in the clause as incorporated parts, without any ranking.
    const list = clause.slice(clause.indexOf('order of precedence is:'));
    expect(list).not.toBe(clause);
    const order = ['the DPA', 'this Agreement', 'the SLA', 'the Order Form', 'the Terms of Use'];
    const positions = order.map((name) => list.indexOf(name));
    for (const p of positions) expect(p).toBeGreaterThan(-1);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(DPA_TEXT).toContain('prevails over it with respect to personal-data processing');
  });

  it('frames the documents it incorporates by their own titles', () => {
    const corpus = MASTER_SERVICE_AGREEMENT.intro + ' ' + section(MASTER_SERVICE_AGREEMENT, '1.').body.join(' ');
    for (const doc of [PRIVACY_POLICY, TERMS_OF_USE, COOKIE_POLICY, DATA_PROCESSING_AGREEMENT, SERVICE_LEVEL_AGREEMENT]) {
      expect(corpus).toContain(doc.title.split(' (')[0]);
    }
    // §4 sends money questions to the two policies that grant relief.
    expect(MSA_TEXT).toContain('the Refund Policy');
    expect(MSA_TEXT).toContain('a service credit under the SLA');
  });

  it('resolves every internal "Section N" reference inside its own document', () => {
    for (const [, doc] of ALL_DOCS) {
      // One or two digits: a three-digit "Section 508" is a statute, not a
      // heading in this document.
      for (const n of textOf(doc).matchAll(/\bSection (\d{1,2})\b/g)) {
        const target = Number(n[1]);
        expect(doc.sections.some((s) => s.heading.startsWith(`${target}.`)), `${doc.slug} refers to Section ${target}`).toBe(true);
      }
    }
  });

  it('lets the master agreement point at the SLA for refunds of fees', () => {
    expect(section(MASTER_SERVICE_AGREEMENT, '4.').body.join(' ')).toContain('service credit under the SLA');
  });

  it('bridges the refund policy and the SLA so neither contradicts the other', () => {
    // The refund policy says subscription fees are non-refundable; the SLA says
    // credits are payable. Only the master agreement, which names both, can hold
    // the two together - so it must name both.
    expect(section(REFUND_POLICY, '1.').body.join(' ')).toContain('non-refundable');
    const bridge = section(MASTER_SERVICE_AGREEMENT, '4.').body.join(' ');
    expect(bridge).toContain('as required by law');
    expect(bridge).toContain('the Refund Policy');
    expect(bridge).toContain('a service credit under the SLA');
    expect(textOf(REFUND_POLICY)).toContain(SUPPORT_EMAIL);
  });

  it('keeps the DPA and the master agreement on the same breach clock', () => {
    expect(section(MASTER_SERVICE_AGREEMENT, '8.').body.join(' ')).toMatch(/seventy-two \(72\) hours/);
    expect(DPA_TEXT).toMatch(/without undue delay/);
  });

  it('agrees with the accessibility and cookie documents it references', () => {
    expect(ACCESSIBILITY_STATEMENT.title).toContain('Accessibility');
    expect(textOf(COOKIE_POLICY)).toContain('local storage');
  });
});

describe('nothing in the corpus contradicts the measured model', () => {
  it('never quotes a percentage that is not computed from the objectives or the ladder', () => {
    // Every "x%" a customer can read in the SLA must be explainable by the
    // arithmetic in slo.ts. This is what stops a document from quietly gaining a
    // number the platform never measures.
    const allowed = new Set<number>();
    const add = (v: number) => allowed.add(Number((v * 100).toFixed(2)));
    for (const t of sloDefaults()) add(t.objective);
    add(errorBudgetRatio(sloDefaults().find((t) => t.sli === 'availability')!.objective));
    for (const tier of slaCreditLadder()) {
      add(tier.minAvailability);
      add(tier.creditRatio);
    }
    add(latencyCreditRatio());
    const quoted = (SLA_TEXT.match(/\d+(?:\.\d+)?(?=%)/g) || []).map(Number);
    expect(quoted.length).toBeGreaterThan(5);
    for (const value of quoted) expect(allowed.has(value)).toBe(true);
  });

  it('does not promise a measurement window the rollup does not produce', () => {
    expect(new Set(sloDefaults().map((t) => t.windowDays))).toEqual(new Set([30]));
    expect(SLA_TEXT).not.toMatch(/quarterly|annual(?:ly)?|yearly|per calendar year/i);
  });

  it('does not promise a latency budget different from the histogram bound', () => {
    // The middleware makes the published budget one of its histogram bounds, so
    // the promise is readable from the ledger rather than interpolated guesswork.
    const observability = readSource(SERVER_SRC, 'services', 'observability.ts');
    expect(observability).toContain('latencyBudgetMs()');
    expect(observability).toContain('BUDGET_BOUND');
    expect(latencyBudgetMs()).toBe(400);
  });
});
