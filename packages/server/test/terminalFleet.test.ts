import { describe, it, expect } from 'vitest';
import {
  ADVANCE_SHIP_HOURS,
  FORM_FACTORS,
  HEARTBEAT_STALE_MINUTES,
  PTS_HORIZON_DAYS,
  RMA_REASONS,
  TAMPER_ESCALATION,
  UNIT_STATUSES,
  canTransitionUnit,
  deviceHealth,
  findSku,
  fleetCost,
  fleetSummary,
  firmwareState,
  intakeReport,
  keyInjectionState,
  normalizeSerial,
  pickReplacement,
  rmaPolicyFor,
  rmaTimeline,
  seedDeviceCatalogue,
  validateSerial,
  warrantyState,
  type DeviceSku,
} from '../src/services/terminalFleet';

// ─── Terminal fleet: catalogue, serials, health, warranty, RMA ──────────────
// The platform does not build hardware, so the value is fleet truth: which SKU, which
// serial, which lane, still under warranty, and what the vendor will actually charge.
// Timestamps are pinned to Friday 13 March 2026 noon UTC.

const NOW = new Date('2026-03-13T12:00:00Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60000).toISOString();
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86400000).toISOString();
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

describe('device catalogue', () => {
  it('ships a coherent SKU list', () => {
    const catalogue = seedDeviceCatalogue();
    expect(catalogue.length).toBeGreaterThanOrEqual(12);
    expect(new Set(catalogue.map((s) => s.code)).size).toBe(catalogue.length);
    for (const sku of catalogue) {
      expect(FORM_FACTORS, sku.code).toContain(sku.formFactor);
      expect(sku.connectivity.length).toBeGreaterThan(0);
      expect(sku.supportedAcquirers.length).toBeGreaterThan(0);
      expect(sku.warrantyMonths).toBeGreaterThanOrEqual(0);
      expect(sku.serialFormat.startsWith('^'), sku.serialFormat).toBe(true);
      expect(() => new RegExp(sku.serialFormat)).not.toThrow();
    }
  });

  it('is honest that phone-as-terminal is not a fleet asset', () => {
    const softspace = seedDeviceCatalogue().filter((s) => s.formFactor === 'SOFTSPACE');
    expect(softspace).toHaveLength(1);
    expect(softspace[0]).toMatchObject({ p2pe: false, pinPad: false, warrantyMonths: 0, msrp: 0, ptsVersion: null });
    expect(seedDeviceCatalogue().filter((s) => !s.p2pe)).toHaveLength(1);
  });

  it('finds SKUs through messy input', () => {
    expect(findSku('clover flex')?.code).toBe('CLOVER_FLEX');
    expect(findSku('ID TECH-Augusta')?.vendor).toBe('ID_TECH');
    expect(findSku(' pax a920 pro ')?.code).toBeUndefined();
    expect(findSku(null)).toBeNull();
    expect(findSku('CLOVER_FLEX', [])).toBeNull();
  });
});

describe('serial validation', () => {
  it('applies each vendor format', () => {
    expect(validateSerial({ code: 'VERIFONE_P400', serial: 'a1b2c3d4e5f60718' })).toMatchObject({ valid: true, normalized: 'A1B2C3D4E5F60718' });
    expect(validateSerial({ code: 'PAX_A920', serial: '01234567890123' }).valid).toBe(true);
    expect(validateSerial({ code: 'CLOVER_FLEX', serial: 'F 1234 5678 90' }).valid).toBe(true);
    expect(validateSerial({ code: 'SOFTSPACE_PHONE', serial: 'se-abc12345' }).valid).toBe(true);
    expect(validateSerial({ code: 'BBPOS_WISEBOX_EVO', serial: 'WB1234567890' }).valid).toBe(true);
    const wrong = validateSerial({ code: 'CLOVER_FLEX', serial: 'X1234567890' });
    expect(wrong.valid).toBe(false);
    expect(wrong.message).toContain('Clover Flex serials look like');
  });

  it('refuses junk and unknown models rather than guessing', () => {
    expect(validateSerial({ code: 'PAX_A920', serial: 'ABC' })).toMatchObject({ valid: false, message: 'Serial is too short to be a device serial number.' });
    expect(validateSerial({ code: 'PAX_A920', serial: '0'.repeat(41) }).message).toContain('longer than any supported format');
    expect(validateSerial({ code: 'NOPE', serial: 'ABC123' }).message).toContain('Unknown terminal model code');
    expect(normalizeSerial('  clo- ver ')).toBe('CLO-VER');
    expect(normalizeSerial(null)).toBe('');
  });

  it('will not wave a serial through on a broken catalogue pattern', () => {
    const catalogue: DeviceSku[] = [{ code: 'BROKEN', vendor: 'TEST', name: 'Broken Reader', formFactor: 'PIN_PAD', connectivity: ['USB'], contactless: false, pinPad: true, checkedBalance: false, p2pe: true, serialFormat: '([0-9', warrantyMonths: 12, supportedAcquirers: ['ADYEN'] }];
    const result = validateSerial({ code: 'BROKEN', serial: 'ANYTHING123' }, { catalogue });
    expect(result.valid).toBe(false);
    expect(result.message).toContain('invalid serial pattern');
  });
});

describe('unit status flow', () => {
  it('moves forward and refuses to un-retire a device', () => {
    expect(canTransitionUnit('IN_STOCK', 'ACTIVE')).toBe(true);
    expect(canTransitionUnit('IN_STOCK', 'OFFLINE')).toBe(false);
    expect(canTransitionUnit('ACTIVE', 'RMA')).toBe(true);
    expect(canTransitionUnit('FAULT', 'ACTIVE')).toBe(true);
    expect(canTransitionUnit('LOST', 'ACTIVE')).toBe(false);
    expect(canTransitionUnit('LOST', 'RMA')).toBe(true);
    expect(canTransitionUnit('RETIRED', 'ACTIVE')).toBe(false);
    expect(canTransitionUnit('active', 'fault')).toBe(true);
  });

  it('treats a blank status as stock and an unknown target as illegal', () => {
    expect(canTransitionUnit(null, 'ASSIGNED')).toBe(true);
    expect(canTransitionUnit(undefined, undefined as any)).toBe(false);
    expect(canTransitionUnit('ACTIVE', 'BOGUS' as any)).toBe(false);
    expect(UNIT_STATUSES).toHaveLength(8);
  });
});

describe('warranty state', () => {
  const flex = findSku('CLOVER_FLEX');

  it('runs from activation when it is known', () => {
    const state = warrantyState({ activatedAt: daysAgo(300) }, flex, { now: NOW });
    expect(state).toMatchObject({ covered: true, daysRemaining: 65, leaseActive: false, monthlyCost: 29 });
    expect(state.monthsRemaining).toBe(2.14);
    expect(state.basis).toBe('12 months from activation');
    expect(iso(state.expiresAt)).toBe(new Date(new Date(daysAgo(300)).getTime() + 12 * 30.44 * 86400000).toISOString());
  });

  it('prefers a recorded end date, then provisioning, then intake', () => {
    expect(warrantyState({ warrantyEndsAt: daysAgo(-30), activatedAt: daysAgo(400) }, flex, { now: NOW })).toMatchObject({ covered: true, daysRemaining: 30, basis: 'Recorded warranty end' });
    expect(warrantyState({ provisionedAt: daysAgo(10) }, flex, { now: NOW }).basis).toBe('12 months from provisioning');
    expect(warrantyState({ createdAt: daysAgo(10) }, flex, { now: NOW }).basis).toBe('12 months from intake');
    const none = warrantyState({}, flex, { now: NOW });
    expect(none).toMatchObject({ covered: false, expiresAt: null, daysRemaining: 0, monthsRemaining: 0, basis: 'No dates recorded' });
  });

  it('says a leased asset is the vendor problem', () => {
    const state = warrantyState({ leased: true, monthlyFee: 33 }, flex, { now: NOW });
    expect(state).toMatchObject({ covered: true, leaseActive: true, monthlyCost: 33 });
    expect(state.basis).toContain('vendor maintains the asset');
    // No fee on the row falls back to the catalogue lease price.
    expect(warrantyState({ leased: true }, flex, { now: NOW }).monthlyCost).toBe(29);
  });

  it('respects a SKU with no warranty instead of defaulting to twelve months', () => {
    const phone = findSku('SOFTSPACE_PHONE');
    const state = warrantyState({ activatedAt: daysAgo(10) }, phone, { now: NOW });
    expect(state.daysRemaining).toBe(-10);
    expect(state.covered).toBe(false);
    expect(state.basis).toContain('0 months');
  });

  it('accepts an explicit month count, including zero', () => {
    expect(warrantyState({ activatedAt: daysAgo(10) }, flex, { now: NOW, months: 24 }).daysRemaining).toBe(721);
    expect(warrantyState({ activatedAt: daysAgo(10) }, flex, { now: NOW, months: 0 }).covered).toBe(false);
    expect(warrantyState({ activatedAt: daysAgo(10) }, null, { now: NOW }).basis).toContain('12 months');
  });
});

describe('device health', () => {
  it('grades the heartbeat age into the four board colours', () => {
    expect(deviceHealth({ lastSeenAt: minutesAgo(2) }, { now: NOW })).toMatchObject({ health: 'ONLINE', minutesSinceSeen: 2, actionable: null });
    const stale = deviceHealth({ lastSeenAt: minutesAgo(45) }, { now: NOW });
    expect(stale.health).toBe('STALE');
    expect(stale.actionable).toContain('No heartbeat for 45 min');
    expect(deviceHealth({ lastSeenAt: minutesAgo(4 * 60) }, { now: NOW })).toMatchObject({ health: 'OFFLINE', actionable: 'Offline 4 h: raise a fault ticket or reassign the lane.' });
    expect(deviceHealth({ lastSeenAt: minutesAgo(25 * 60) }, { now: NOW }).health).toBe('DEAD');
    expect(stale.health).not.toBe('ONLINE');
    expect(HEARTBEAT_STALE_MINUTES).toBe(30);
  });

  it('separates never-checked-in from lost signal', () => {
    const never = deviceHealth({ lastSeenAt: null }, { now: NOW });
    expect(never).toMatchObject({ health: 'NEVER_SEEN', minutesSinceSeen: null });
    expect(never.actionable).toContain('never checked in');
    expect(deviceHealth({ lastSeenAt: 'garbage' }, { now: NOW }).health).toBe('NEVER_SEEN');
    expect(deviceHealth({ lastSeenAt: minutesAgo(-5) }, { now: NOW })).toMatchObject({ health: 'ONLINE', minutesSinceSeen: 0 });
  });

  it('reports a fault-flagged device as a fault, not as a missed heartbeat', () => {
    const view = deviceHealth({ lastSeenAt: minutesAgo(1), status: 'FAULT' }, { now: NOW });
    expect(view.health).toBe('STALE');
    expect(view.actionable).toContain('flagged FAULT');
    expect(view.actionable).not.toContain('check power and Wi-Fi');
  });

  it('tracks low battery independently of connectivity', () => {
    expect(deviceHealth({ lastSeenAt: minutesAgo(1), batteryPercent: 10 }, { now: NOW })).toMatchObject({ health: 'ONLINE', lowBattery: true, actionable: 'Battery at 10% — charge before service.' });
    expect(deviceHealth({ lastSeenAt: minutesAgo(1), batteryPercent: 15, lowBatteryPercent: 25 }, { now: NOW }).lowBattery).toBe(true);
    expect(deviceHealth({ lastSeenAt: minutesAgo(1), batteryPercent: 0 }, { now: NOW })).toMatchObject({ batteryPercent: 0, lowBattery: true });
    expect(deviceHealth({ lastSeenAt: minutesAgo(1), batteryPercent: null }, { now: NOW })).toMatchObject({ batteryPercent: null, lowBattery: false });
    expect(deviceHealth({ lastSeenAt: minutesAgo(300), batteryPercent: 5 }, { now: NOW }).lowBattery).toBe(true);
  });

  it('honours tenant thresholds and keeps them ordered', () => {
    const tight = { now: NOW, staleMinutes: 60, offlineMinutes: 90, deadMinutes: 120 };
    expect(deviceHealth({ lastSeenAt: minutesAgo(100) }, tight).health).toBe('OFFLINE');
    expect(deviceHealth({ lastSeenAt: minutesAgo(130) }, tight).health).toBe('DEAD');
    // A nonsense threshold cannot collapse the bands: offline is clamped above stale,
    // so a device goes stale before it can ever be declared offline.
    const nonsense = { now: NOW, staleMinutes: 60, offlineMinutes: 5 };
    expect(deviceHealth({ lastSeenAt: minutesAgo(50) }, nonsense).health).toBe('ONLINE');
    expect(deviceHealth({ lastSeenAt: minutesAgo(61) }, nonsense).health).toBe('STALE');
    expect(deviceHealth({ lastSeenAt: minutesAgo(100) }, nonsense).health).toBe('OFFLINE');
    expect(deviceHealth({ lastSeenAt: minutesAgo(5) }, { now: NOW, staleMinutes: 0 }).health).toBe('ONLINE');
  });
});

describe('fleet summary', () => {
  const units = [
    { id: 'u1', modelCode: 'PAX_A920', serial: '01234567890123', status: 'ACTIVE', lastSeenAt: minutesAgo(5), batteryPercent: 80, activatedAt: daysAgo(100) },
    { id: 'u2', modelCode: 'VERIFONE_P400', serial: 'A1B2C3D4E5F60718', status: 'ACTIVE', lastSeenAt: minutesAgo(4 * 60), activatedAt: daysAgo(350) },
    { id: 'u3', modelCode: 'CLOVER_FLEX', serial: 'F1234567890', status: 'ASSIGNED', lastSeenAt: null, leased: true },
    { id: 'u4', modelCode: 'BBPOS_CHIPPER_2X', serial: 'CL1234567890', status: 'FAULT', lastSeenAt: minutesAgo(1), activatedAt: daysAgo(400) },
    { id: 'u5', modelCode: 'INGENICO_LANE3000', serial: 'AB1234567890', status: 'RMA', lastSeenAt: minutesAgo(2 * 24 * 60) },
    { id: 'u6', modelCode: 'VERIFONE_VX820', serial: '0123456789ABCDEF', status: 'RETIRED', lastSeenAt: null },
    { id: 'u7', modelCode: 'MYSTERY_BOX', serial: 'X1', status: 'ACTIVE', lastSeenAt: minutesAgo(45), createdAt: daysAgo(700) },
  ];

  it('rolls the board up the way an ops desk reads it', () => {
    const view = fleetSummary(units, { now: NOW });
    expect(view).toMatchObject({ total: 7, online: 1, stale: 2, offline: 1, dead: 1, neverSeen: 2, utilization: 60, outOfWarranty: 2, warrantyExpiring: 1, leaseMonthlyCost: 29 });
    expect(view.byStatus).toEqual({ ACTIVE: 3, ASSIGNED: 1, FAULT: 1, RMA: 1, RETIRED: 1 });
    expect(view.byModel.VERIFONE_P400).toBe(1);
    expect(view.needsAttention.map((n) => n.id)).toEqual(['u2', 'u3', 'u4', 'u7']);
    expect(view.needsAttention.find((n) => n.id === 'u3')?.issue).toContain('never checked in');
  });

  it('keeps retired and RMA units off the attention list', () => {
    const view = fleetSummary(units, { now: NOW });
    expect(view.needsAttention.map((n) => n.id)).not.toContain('u5');
    expect(view.needsAttention.map((n) => n.id)).not.toContain('u6');
  });

  it('widens or narrows the warranty warning band', () => {
    expect(fleetSummary(units, { now: NOW, expiringDays: 300 }).warrantyExpiring).toBe(2);
    expect(fleetSummary(units, { now: NOW, expiringDays: 10 }).warrantyExpiring).toBe(0);
  });

  it('warns about PTS approvals inside the horizon', () => {
    expect(fleetSummary([], { now: NOW }).ptsExpiring).toEqual([]);
    const catalogue: DeviceSku[] = [
      { code: 'OLD_PAD', vendor: 'TEST', name: 'Old Pad', formFactor: 'PIN_PAD', connectivity: ['USB'], contactless: false, pinPad: true, checkedBalance: false, p2pe: true, serialFormat: '^O[A-Z0-9]+$', warrantyMonths: 12, supportedAcquirers: ['ADYEN'], ptsExpiresAt: daysAgo(-30) },
      { code: 'NEW_PAD', vendor: 'TEST', name: 'New Pad', formFactor: 'PIN_PAD', connectivity: ['USB'], contactless: false, pinPad: true, checkedBalance: false, p2pe: true, serialFormat: '^N[A-Z0-9]+$', warrantyMonths: 12, supportedAcquirers: ['ADYEN'], ptsExpiresAt: daysAgo(-(PTS_HORIZON_DAYS + 400)) },
    ];
    expect(fleetSummary([], { now: NOW, catalogue }).ptsExpiring).toEqual([{ code: 'OLD_PAD', name: 'Old Pad', expiresAt: daysAgo(-30) }]);
  });

  it('survives an empty fleet', () => {
    expect(fleetSummary([], { now: NOW })).toMatchObject({ total: 0, online: 0, utilization: 0, needsAttention: [], leaseMonthlyCost: 0, byStatus: {}, byModel: {} });
    expect(fleetSummary(null as any, { now: NOW }).total).toBe(0);
  });
});

describe('RMA policy', () => {
  it('quarantines suspected tampering instead of shipping it', () => {
    const policy = rmaPolicyFor({ reason: 'SUSPECTED_TAMPER', covered: true });
    expect(policy).toMatchObject({ advanceExchange: false, chargeable: false, fee: 0, shipByHours: 0, disposition: 'TERMINATED', escalation: TAMPER_ESCALATION });
    expect(policy.requiresEvidence).toHaveLength(4);
    expect(policy.note).toContain('Quarantine');
    expect(policy.note).toContain('PCI-DSS');
  });

  it('charges a lost device at replacement cost, or at the quoted fee', () => {
    expect(rmaPolicyFor({ reason: 'LOST', msrp: 299 })).toMatchObject({ chargeable: true, fee: 299, disposition: 'REPLACED', shipByHours: ADVANCE_SHIP_HOURS * 2 });
    expect(rmaPolicyFor({ reason: 'LOST', msrp: 299, fee: 40 }).fee).toBe(40);
    expect(rmaPolicyFor({ reason: 'LOST', msrp: 299 }, { replacementFeePercent: 50 }).fee).toBe(149.5);
    const leased = rmaPolicyFor({ reason: 'LOST', msrp: 299, leased: true, fee: 40 });
    expect(leased.fee).toBe(40);
    expect(leased.note).toContain('the vendor owns the hardware');
    expect(rmaPolicyFor({ reason: 'LOST' }).fee).toBe(0); // nothing on record to charge against
  });

  it('retires what cannot be repaired', () => {
    expect(rmaPolicyFor({ reason: 'END_OF_SUPPORT' })).toMatchObject({ disposition: 'RETIRED', chargeable: false, fee: 0, advanceExchange: false, requiresEvidence: ['FIRMWARE_VERSION', 'PTS_STATUS'] });
  });

  it('treats damage differently inside and outside warranty', () => {
    expect(rmaPolicyFor({ reason: 'DAMAGE', covered: true, msrp: 449 })).toMatchObject({ chargeable: false, fee: 0, disposition: 'REPAIRED' });
    expect(rmaPolicyFor({ reason: 'DAMAGE', covered: false, leased: true, msrp: 449 }).fee).toBe(0);
    const out = rmaPolicyFor({ reason: 'DAMAGE', covered: false, msrp: 449 });
    expect(out).toMatchObject({ chargeable: true, fee: 449 });
    expect(out.requiresEvidence).toEqual(['PHOTO_OF_DAMAGE']);
  });

  it('sends covered faults down the advance-exchange path', () => {
    const reader = rmaPolicyFor({ reason: 'READER_FAULT', covered: true, msrp: 449 });
    expect(reader).toMatchObject({ advanceExchange: true, chargeable: false, fee: 0, shipByHours: ADVANCE_SHIP_HOURS, disposition: 'REPAIRED' });
    expect(reader.requiresEvidence).toEqual(['READER_LOG', 'FAILED_TRANSACTION_IDS']);
    expect(reader.note).toContain('Advance exchange');
    expect(rmaPolicyFor({ reason: 'BATTERY', covered: true }).disposition).toBe('REPLACED');
    expect(rmaPolicyFor({ reason: 'screen', covered: true }).disposition).toBe('REPLACED');
    expect(rmaPolicyFor({ reason: 'NETWORK', covered: true }).requiresEvidence).toEqual(['WIFI_DIAGNOSTIC', 'PING_TRACE']);
    expect(rmaPolicyFor({ reason: 'NO_POWER', covered: true }).requiresEvidence).toEqual(['CHARGER_SWAPPED', 'OUTLET_TESTED']);
  });

  it('bills an out-of-warranty repair and defaults an unknown reason sensibly', () => {
    const paid = rmaPolicyFor({ reason: 'READER_FAULT', covered: false, msrp: 300 });
    expect(paid).toMatchObject({ advanceExchange: false, chargeable: true, fee: 300 });
    expect(paid.note).toContain('Return-to-base');
    expect(rmaPolicyFor({}).reason ?? true).toBeTruthy();
    expect(rmaPolicyFor({ reason: 'WHATEVER', covered: true }).disposition).toBe('REPAIRED');
    expect(RMA_REASONS.length).toBeGreaterThan(6);
  });
});

describe('RMA timeline', () => {
  it('derives the ship-by deadline and marks it overdue', () => {
    const view = rmaTimeline({ openedAt: minutesAgo(30 * 60), status: 'OPEN' }, { now: NOW });
    expect(view.hoursOpen).toBe(30);
    expect(iso(view.shipBy)).toBe(new Date(NOW.getTime() - 30 * 3600000 + ADVANCE_SHIP_HOURS * 3600000).toISOString());
    expect(view.overdue).toBe(true);
    expect(view.slaLabel).toBe('Aging');
    expect(view.dueBackBy).toBeNull();
  });

  it('tracks the return of an advance-exchange unit', () => {
    const shipBy = minutesAgo(20 * 24 * 60);
    const view = rmaTimeline({ openedAt: daysAgo(25), shipBy, advanceExchange: true, status: 'SHIPPED' }, { now: NOW });
    expect(iso(view.dueBackBy)).toBe(new Date(new Date(shipBy).getTime() + 14 * 86400000).toISOString());
    expect(view.breachedReturn).toBe(true);
    expect(view.slaLabel).toBe('Breached');
    expect(rmaTimeline({ openedAt: daysAgo(25), shipBy, advanceExchange: true, receivedAt: daysAgo(3), status: 'SHIPPED' }, { now: NOW }).breachedReturn).toBe(false);
    expect(rmaTimeline({ openedAt: daysAgo(25), shipBy, advanceExchange: true, status: 'SHIPPED' }, { now: NOW, returnDays: 30 }).breachedReturn).toBe(false);
  });

  it('does not nag about closed tickets or invent a clock', () => {
    expect(rmaTimeline({ openedAt: daysAgo(40), shipBy: daysAgo(39), status: 'RESOLVED' }, { now: NOW })).toMatchObject({ overdue: false, slaLabel: 'Closed' });
    const empty = rmaTimeline({}, { now: NOW });
    expect(empty).toMatchObject({ openedAt: null, shipBy: null, dueBackBy: null, overdue: false, breachedReturn: false, hoursOpen: 0, slaLabel: 'Within SLA' });
    expect(rmaTimeline({ openedAt: daysAgo(-2), status: 'OPEN' }, { now: NOW }).hoursOpen).toBeLessThanOrEqual(0);
    expect(rmaTimeline({ openedAt: daysAgo(1), status: 'OPEN' }, { now: NOW }).slaLabel).toBe('Within SLA');
  });
});

describe('replacement picking', () => {
  const spares = [
    { id: 'live-other', modelCode: 'PAX_A920', status: 'ACTIVE', locationId: 'loc-9' },
    { id: 'assigned-elsewhere', modelCode: 'PAX_A920', status: 'ASSIGNED', locationId: 'loc-8' },
    { id: 'shelf-elsewhere', modelCode: 'PAX_A920', status: 'IN_STOCK', locationId: 'loc-7' },
    { id: 'shelf-onsite', modelCode: 'VERIFONE_P400', status: 'IN_STOCK', locationId: 'loc-1' },
    { id: 'shelf-onsite-same', modelCode: 'PAX_A920', status: 'IN_STOCK', locationId: 'loc-1' },
    { id: 'retired-one', modelCode: 'PAX_A920', status: 'RETIRED', locationId: 'loc-1' },
  ];
  const failed = { modelCode: 'pax_a920', locationId: 'loc-1' };

  it('takes the same model already sitting on site', () => {
    expect(pickReplacement(spares, failed)).toEqual({ unitId: 'shelf-onsite-same', basis: 'Same model, already on site.' });
  });

  it('prefers a shelf spare over robbing a working lane', () => {
    const elsewhere = pickReplacement(spares.filter((s) => s.locationId !== 'loc-1'), { modelCode: 'PAX_A920', locationId: 'loc-1' });
    expect(elsewhere?.unitId).toBe('shelf-elsewhere');
    expect(elsewhere?.basis).toBe('Same model, on the shelf.');
    const onlyLive = pickReplacement([spares[0]], { modelCode: 'PAX_A920', locationId: 'loc-1' });
    expect(onlyLive).toEqual({ unitId: 'live-other', basis: 'Same model, in service at another lane.' });
  });

  it('falls back to a different model on site, then anything', () => {
    const onsite = pickReplacement([spares[3]], { modelCode: 'CLOVER_MINI', locationId: 'loc-1' });
    expect(onsite).toEqual({ unitId: 'shelf-onsite', basis: 'Different model, already on site.' });
    expect(pickReplacement([spares[2], spares[1]], { modelCode: 'CLOVER_MINI', locationId: 'loc-1' })).toEqual({ unitId: 'shelf-elsewhere', basis: 'Different model, on the shelf. Ship to site.' });
    // Even with no model and no site match, a shelf spare beats pulling a live lane.
    expect(pickReplacement([spares[0], spares[2]], { modelCode: 'CLOVER_MINI', locationId: 'loc-1' })).toEqual({ unitId: 'shelf-elsewhere', basis: 'Different model, on the shelf. Ship to site.' });
    expect(pickReplacement([], failed)).toBeNull();
    expect(pickReplacement([{ id: 'r', status: 'RETIRED' }], failed)).toBeNull();
    expect(pickReplacement([{ id: 'nostatus' }], failed)?.unitId).toBe('nostatus');
  });
});

describe('key injection and firmware', () => {
  it('refuses to call an unkeyed device usable', () => {
    expect(keyInjectionState({})).toMatchObject({ ready: false, nextAction: expect.stringContaining('Run key injection') });
    expect(keyInjectionState({ publicKeyRef: '  ' }).message).toContain('No DUKPT/PGP key-injection ceremony');
    expect(keyInjectionState({ publicKeyRef: 'KIF-9' })).toMatchObject({ ready: false, message: 'Keys injected but the device was never provisioned to a location.' });
    const ready = keyInjectionState({ publicKeyRef: 'KIF-2026-000123', provisionedAt: daysAgo(20) });
    expect(ready.ready).toBe(true);
    expect(ready.message).toContain('KIF-2026-000');
    expect(ready.nextAction).toContain('Record the firmware version');
    expect(keyInjectionState({ publicKeyRef: 'KIF-2026-000123', provisionedAt: daysAgo(20), firmware: '6.1.2' }).nextAction).toBeNull();
  });

  it('compares firmware numerically, not as text', () => {
    expect(firmwareState({ firmware: '6.1.2' }, '6.1.10')).toMatchObject({ behind: true, note: 'Upgrade available: 6.1.2 → 6.1.10.' });
    expect(firmwareState({ firmware: '6.1.10' }, '6.1.2' ).behind).toBe(false);
    expect(firmwareState({ firmware: 'VOS-50.1.3' }, '50.1.3' )).toMatchObject({ behind: false, note: 'Firmware is current.' });
    expect(firmwareState({}, '1.0.0').note).toBe('Firmware version not reported by the device.');
    expect(firmwareState({ firmware: '1.0' }, null).note).toBe('No reference firmware on record.');
    expect(firmwareState({ firmware: '1.0' }, '  ').latest).toBeNull();
  });
});

describe('fleet cost', () => {
  it('puts lease and purchase side by side', () => {
    const units = [
      { modelCode: 'PAX_A920', leased: true },
      { modelCode: 'PAX_A920', leased: true, monthlyFee: 25 },
      { modelCode: 'CLOVER_STATION_DUO' },
    ];
    const view = fleetCost(units, { months: 12 });
    expect(view).toMatchObject({
      months: 12,
      units: 3,
      owned: 1,
      rented: 2,
      lease: 528,
      purchased: 1499,
      monthlyLease: 44,
      rentedPurchase: 518,
      breakEvenMonths: 11.77,
    });
    expect(fleetCost([{ modelCode: 'PAX_A35' }], { months: 12 }).breakEvenMonths).toBeNull();
    expect(fleetCost([{ modelCode: 'PAX_A35', leased: true }], { months: 12 }).purchased).toBe(0);
    expect(fleetCost([], {}).units).toBe(0);
    expect(fleetCost([{ modelCode: 'GHOST', leased: true }], { months: 6 })).toMatchObject({ lease: 0, breakEvenMonths: null });
    expect(fleetCost([{ modelCode: 'GHOST' }], { months: 0 }).months).toBe(12);
  });
});

describe('intake report', () => {
  it('splits a pasted serial list into usable, rejected and duplicate', () => {
    const report = intakeReport(
      { code: 'CLOVER_FLEX', serials: ['F1234567890', ' f1234567891 ', 'XXXXXXXXXX', 'F1234567890', 'F1234567892'] },
      { existing: ['F1234567893'] },
    );
    expect(report.valid).toEqual(['F1234567890', 'F1234567891', 'F1234567892']);
    expect(report.invalid).toEqual([{ serial: 'XXXXXXXXXX', message: expect.stringContaining('Clover Flex serials look like') }]);
    expect(report.duplicates).toEqual(['F1234567890']);
  });

  it('flags serials already owned by another tenant as duplicates', () => {
    const report = intakeReport({ code: 'PAX_A35', serials: ['02123456789012'] }, { existing: [' 02 123456789012'] });
    expect(report.valid).toEqual([]);
    expect(report.duplicates).toEqual(['02123456789012']);
  });

  it('handles an empty batch and an unknown model', () => {
    expect(intakeReport({ code: 'PAX_A35', serials: [] })).toEqual({ valid: [], invalid: [], duplicates: [] });
    expect(intakeReport({ serials: [null, 42] } as any).invalid).toHaveLength(2);
    const unknown = intakeReport({ code: 'GHOST', serials: ['ABC123'] });
    expect(unknown.invalid[0].message).toContain('Unknown terminal model code');
  });
});
