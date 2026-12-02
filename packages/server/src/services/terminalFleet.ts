// ─── TERMINAL HARDWARE CATALOGUE + FLEET / RMA ──────────────────────────────
// Clover ships Flex and Station Duo, Square ships its own readers, Chase puts an
// InContext terminal on the counter and Stax/Merchant One resell a fleet they do
// not manufacture. We do not build hardware either — what the platform needs is
// fleet truth: which SKUs are supported, which serial belongs to which lane, when
// the warranty runs out, whether the device checked in recently, and how an
// exchange happens. Without that, "lane 4's reader is dead" is a phone call; with
// it, it is a query with an SLA attached.
//
// Pure module: catalogue + unit rows in, verdicts out.
import { round2 } from './moneyMath.js';

export type FormFactor = 'PIN_PAD' | 'SMART_TERMINAL' | 'MOBILE_READER' | 'SOFTSPACE' | 'STATION' | 'KIOSK';
export const FORM_FACTORS: FormFactor[] = ['PIN_PAD', 'SMART_TERMINAL', 'MOBILE_READER', 'SOFTSPACE', 'STATION', 'KIOSK'];

export type Connectivity = 'WIFI' | 'ETHERNET' | 'CELLULAR' | 'BLUETOOTH' | 'USB';
export const CONNECTIVITIES: Connectivity[] = ['WIFI', 'ETHERNET', 'CELLULAR', 'BLUETOOTH', 'USB'];

export type UnitStatus = 'IN_STOCK' | 'ASSIGNED' | 'ACTIVE' | 'OFFLINE' | 'FAULT' | 'RMA' | 'RETIRED' | 'LOST';
export const UNIT_STATUSES: UnitStatus[] = ['IN_STOCK', 'ASSIGNED', 'ACTIVE', 'OFFLINE', 'FAULT', 'RMA', 'RETIRED', 'LOST'];

export type RmaReason = 'NO_POWER' | 'READER_FAULT' | 'BATTERY' | 'SCREEN' | 'NETWORK' | 'DAMAGE' | 'SUSPECTED_TAMPER' | 'LOST' | 'END_OF_SUPPORT';
export const RMA_REASONS: RmaReason[] = ['NO_POWER', 'READER_FAULT', 'BATTERY', 'SCREEN', 'NETWORK', 'DAMAGE', 'SUSPECTED_TAMPER', 'LOST', 'END_OF_SUPPORT'];

/** Minutes without a heartbeat before a device counts as offline. */
export const HEARTBEAT_STALE_MINUTES = 30;
/** Hours a replacement must ship within on an advance-exchange contract. */
export const ADVANCE_SHIP_HOURS = 24;
/** Suspected tampering is a PCI-DSS incident, not a repair ticket. */
export const TAMPER_ESCALATION = 'TERMINAL_TAMPER_SUSPECTED';
/** How far ahead the fleet board warns about a PTS approval running out. */
export const PTS_HORIZON_DAYS = 365;

export interface DeviceSku {
  code: string;
  vendor: string;
  name: string;
  formFactor: FormFactor;
  connectivity: Connectivity[];
  os?: string | null;
  contactless: boolean;
  pinPad: boolean;
  checkedBalance: boolean;
  p2pe: boolean;
  ptsVersion?: string | null;
  /** PTS approval expiry: after this the device cannot be used for new attestations. */
  ptsExpiresAt?: string | null;
  serialFormat: string;
  msrp?: number | null;
  monthlyLease?: number | null;
  warrantyMonths: number;
  supportedAcquirers: string[];
  documentationUrl?: string | null;
  notes?: string;
}

/**
 * Supported SKUs.
 *
 * The serial patterns are the vendors' real formats, because fleet intake is where
 * a typo becomes an untraceable asset. `SOFTSPACE` entries are phone-as-terminal
 * solutions: they have no serial and no P2PE attestation of ours, which is exactly
 * the constraint that makes Tap to Pay on iPhone an SDK integration rather than a
 * feature we can implement here (see docs/COMPETITOR-PARITY.md §non-goals).
 */
export function seedDeviceCatalogue(): DeviceSku[] {
  return [
    {
      code: 'CLOVER_FLEX', vendor: 'CLOVER', name: 'Clover Flex', formFactor: 'SMART_TERMINAL', connectivity: ['WIFI', 'CELLULAR'], os: 'Clover OS',
      contactless: true, pinPad: true, checkedBalance: true, p2pe: true, ptsVersion: 'PTS 6.1', serialFormat: '^F[A-Z0-9]{10}$', msrp: 299, monthlyLease: 29, warrantyMonths: 12,
      supportedAcquirers: ['FIRST_DATA'], notes: 'First Data-owned estate; needs a Fiserv-compatible processor.',
    },
    {
      code: 'CLOVER_MINI', vendor: 'CLOVER', name: 'Clover Mini', formFactor: 'STATION', connectivity: ['WIFI', 'ETHERNET'], os: 'Clover OS',
      contactless: true, pinPad: true, checkedBalance: false, p2pe: true, ptsVersion: 'PTS 6.1', serialFormat: '^M[A-Z0-9]{10}$', msrp: 499, monthlyLease: 49, warrantyMonths: 12,
      supportedAcquirers: ['FIRST_DATA'],
    },
    {
      code: 'CLOVER_STATION_DUO', vendor: 'CLOVER', name: 'Clover Station Duo', formFactor: 'STATION', connectivity: ['ETHERNET', 'WIFI'], os: 'Clover OS',
      contactless: true, pinPad: true, checkedBalance: false, p2pe: true, ptsVersion: 'PTS 6.1', serialFormat: '^D[A-Z0-9]{10}$', msrp: 1499, monthlyLease: 89, warrantyMonths: 12,
      supportedAcquirers: ['FIRST_DATA'],
    },
    {
      code: 'VERIFONE_P400', vendor: 'VERIFONE', name: 'Verifone P400', formFactor: 'SMART_TERMINAL', connectivity: ['ETHERNET', 'WIFI'], os: 'VOS 50',
      contactless: true, pinPad: true, checkedBalance: true, p2pe: true, ptsVersion: 'PTS 6.2', serialFormat: '^[0-9A-F]{16}$', msrp: 449, monthlyLease: 25, warrantyMonths: 12,
      supportedAcquirers: ['STRIPE', 'WORLDPAY', 'ADYEN', 'NUVEI'], documentationUrl: 'https://www.verifone.com',
    },
    {
      code: 'VERIFONE_T650P', vendor: 'VERIFONE', name: 'Verifone T650p', formFactor: 'SMART_TERMINAL', connectivity: ['WIFI', 'CELLULAR', 'BLUETOOTH'], os: 'VOS 50',
      contactless: true, pinPad: true, checkedBalance: true, p2pe: true, ptsVersion: 'PTS 6.2', serialFormat: '^T6[A-Z0-9]{12}$', msrp: 399, monthlyLease: 29, warrantyMonths: 12,
      supportedAcquirers: ['STRIPE', 'WORLDPAY', 'ADYEN'], notes: 'Portable: battery is the most common RMA cause.',
    },
    {
      code: 'VERIFONE_VX820', vendor: 'VERIFONE', name: 'Verifone MX925/VX820', formFactor: 'PIN_PAD', connectivity: ['ETHERNET'], os: 'VOS 37',
      contactless: true, pinPad: true, checkedBalance: true, p2pe: true, ptsVersion: 'PTS 5.1', ptsExpiresAt: '2027-12-31', serialFormat: '^[0-9A-F]{16}$', msrp: 249, monthlyLease: 15, warrantyMonths: 12,
      supportedAcquirers: ['WORLDPAY', 'ELAVON'], notes: 'Legacy platform; plan replacement before PTS expiry.',
    },
    {
      code: 'PAX_A920', vendor: 'PAX', name: 'PAX A920 Pro', formFactor: 'SMART_TERMINAL', connectivity: ['WIFI', 'CELLULAR', 'BLUETOOTH'], os: 'PAXOS',
      contactless: true, pinPad: true, checkedBalance: true, p2pe: true, ptsVersion: 'PTS 6.1', serialFormat: '^01[0-9]{12}$', msrp: 259, monthlyLease: 19, warrantyMonths: 12,
      supportedAcquirers: ['ADYEN', 'NUVEI', 'CHECKOUT', 'AUTHORIZE_NET'],
    },
    {
      code: 'PAX_A35', vendor: 'PAX', name: 'PAX A35', formFactor: 'SMART_TERMINAL', connectivity: ['ETHERNET', 'WIFI'], os: 'PAXOS',
      contactless: true, pinPad: true, checkedBalance: true, p2pe: true, ptsVersion: 'PTS 6.1', serialFormat: '^02[0-9]{12}$', msrp: 199, monthlyLease: 12, warrantyMonths: 12,
      supportedAcquirers: ['ADYEN', 'NUVEI', 'CHECKOUT'],
    },
    {
      code: 'PAX_A77', vendor: 'PAX', name: 'PAX A77', formFactor: 'SMART_TERMINAL', connectivity: ['WIFI', 'CELLULAR', 'BLUETOOTH'], os: 'PAXOS',
      contactless: true, pinPad: true, checkedBalance: true, p2pe: true, ptsVersion: 'PTS 6.2', serialFormat: '^03[0-9]{12}$', msrp: 349, monthlyLease: 29, warrantyMonths: 12,
      supportedAcquirers: ['ADYEN', 'NUVEI', 'CHECKOUT'], notes: 'Printer-equipped mobile; the usual food-truck choice.',
    },
    {
      code: 'INGENICO_LANE3000', vendor: 'INGENICO', name: 'Ingenico Lane/3000', formFactor: 'PIN_PAD', connectivity: ['ETHERNET', 'WIFI'], os: 'Linx 4000',
      contactless: true, pinPad: true, checkedBalance: false, p2pe: true, ptsVersion: 'PTS 6.1', serialFormat: '^[A-Z]{2}[0-9]{10}$', msrp: 349, monthlyLease: 19, warrantyMonths: 12,
      supportedAcquirers: ['ADYEN', 'WORLDPAY', 'NUVEI'],
    },
    {
      code: 'INGENICO_MOVE5000', vendor: 'INGENICO', name: 'Ingenico Move/5000', formFactor: 'SMART_TERMINAL', connectivity: ['WIFI', 'BLUETOOTH'], os: 'Linx 4000',
      contactless: true, pinPad: true, checkedBalance: true, p2pe: true, ptsVersion: 'PTS 6.1', serialFormat: '^[A-Z]{2}[0-9]{10}$', msrp: 429, monthlyLease: 29, warrantyMonths: 12,
      supportedAcquirers: ['ADYEN', 'WORLDPAY', 'CHECKOUT'],
    },
    {
      code: 'INGENICO_LINK2500', vendor: 'INGENICO', name: 'Ingenico Link/2500', formFactor: 'MOBILE_READER', connectivity: ['BLUETOOTH', 'USB'], os: 'uPOS',
      contactless: true, pinPad: true, checkedBalance: false, p2pe: true, ptsVersion: 'PTS 6.1', serialFormat: '^[A-Z]{2}[0-9]{10}$', msrp: 149, monthlyLease: 9, warrantyMonths: 12,
      supportedAcquirers: ['ADYEN', 'WORLDPAY'], notes: 'Pairs to a tablet; not standalone.',
    },
    {
      code: 'BBPOS_CHIPPER_2X', vendor: 'BBPOS', name: 'BBPOS Chipper 2X BT', formFactor: 'MOBILE_READER', connectivity: ['BLUETOOTH'], os: null,
      contactless: true, pinPad: false, checkedBalance: false, p2pe: true, ptsVersion: 'PTS 6.1', serialFormat: '^CL[A-Z0-9]{10}$', msrp: 59, monthlyLease: 0, warrantyMonths: 12,
      supportedAcquirers: ['STRIPE'], notes: 'No PIN pad: debit requires the app to run the CVM, which limits contact support.',
    },
    {
      code: 'BBPOS_WISEBOX_EVO', vendor: 'BBPOS', name: 'BBPOS WisePOS E', formFactor: 'SMART_TERMINAL', connectivity: ['WIFI', 'ETHERNET'], os: null,
      contactless: true, pinPad: true, checkedBalance: true, p2pe: true, ptsVersion: 'PTS 6.2', serialFormat: '^WB[A-Z0-9]{10}$', msrp: 249, monthlyLease: 15, warrantyMonths: 12,
      supportedAcquirers: ['STRIPE', 'NUVEI'],
    },
    {
      code: 'NEWLAND_N950', vendor: 'NEWLAND', name: 'Newland N950', formFactor: 'SMART_TERMINAL', connectivity: ['WIFI', 'CELLULAR', 'BLUETOOTH'], os: 'Android',
      contactless: true, pinPad: true, checkedBalance: true, p2pe: true, ptsVersion: 'PTS 6.2', serialFormat: '^N9[A-Z0-9]{12}$', msrp: 279, monthlyLease: 19, warrantyMonths: 12,
      supportedAcquirers: ['ADYEN', 'CHECKOUT', 'AUTHORIZE_NET'],
    },
    {
      code: 'DEJAVOO_Z11', vendor: 'DEJAVOO', name: 'Dejavoo Z11', formFactor: 'SMART_TERMINAL', connectivity: ['WIFI', 'CELLULAR'], os: 'Linux',
      contactless: true, pinPad: true, checkedBalance: true, p2pe: true, ptsVersion: 'PTS 6.1', serialFormat: '^Z11[0-9]{10}$', msrp: 299, monthlyLease: 21, warrantyMonths: 12,
      supportedAcquirers: ['ELAVON', 'WORLDPAY'],
    },
    {
      code: 'IDTECH_AUGUSTA', vendor: 'ID_TECH', name: 'ID TECH Augusta', formFactor: 'MOBILE_READER', connectivity: ['BLUETOOTH', 'USB'], os: null,
      contactless: true, pinPad: false, checkedBalance: false, p2pe: true, ptsVersion: 'PTS 6.1', serialFormat: '^AU[0-9]{12}$', msrp: 89, monthlyLease: 0, warrantyMonths: 12,
      supportedAcquirers: ['AUTHORIZE_NET', 'NUVEI'],
    },
    {
      code: 'SOFTSPACE_PHONE', vendor: 'PLATFORM', name: 'Phone-as-terminal (softspace)', formFactor: 'SOFTSPACE', connectivity: ['WIFI', 'CELLULAR'], os: 'iOS / Android',
      contactless: true, pinPad: false, checkedBalance: false, p2pe: false, ptsVersion: null, serialFormat: '^SE-[A-Z0-9]{8,36}$', msrp: 0, monthlyLease: 0, warrantyMonths: 0,
      supportedAcquirers: ['STRIPE', 'ADYEN'], notes: 'NFC is driven by the vendor SDK (Tap to Pay on iPhone / Android). No fleet asset, no warranty, no key injection: it is a licensing and SDK constraint, not a missing feature.',
    },
  ];
}

export function findSku(code: unknown, catalogue: DeviceSku[] = seedDeviceCatalogue()): DeviceSku | null {
  const key = String(code || '').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
  if (!key) return null;
  const byCode = (value: string) => value.toUpperCase();
  return (
    catalogue.find((sku) => byCode(sku.code) === key) ||
    // `ID TECH Augusta` and `IDTECH_AUGUSTA` are the same device: separators are
    // noise an operator types freely, and refusing intake over one is a false negative.
    catalogue.find((sku) => byCode(sku.code).replace(/_/g, '') === key.replace(/_/g, '')) ||
    null
  );
}

export function normalizeSerial(serial: unknown): string {
  return String(serial || '').toUpperCase().replace(/\s+/g, '');
}

/** Validate a serial against the SKU pattern; unknown SKUs are refused, not guessed. */
export function validateSerial(input: { code?: unknown; serial?: unknown }, opts: { catalogue?: DeviceSku[] } = {}): { valid: boolean; normalized: string; message: string } {
  const sku = findSku(input.code, opts.catalogue);
  const normalized = normalizeSerial(input.serial);
  if (!sku) return { valid: false, normalized, message: 'Unknown terminal model code. Add the SKU to the catalogue first.' };
  if (normalized.length < 6) return { valid: false, normalized, message: 'Serial is too short to be a device serial number.' };
  if (normalized.length > 40) return { valid: false, normalized, message: 'Serial is longer than any supported format.' };
  try {
    if (!new RegExp(sku.serialFormat).test(normalized)) {
      return { valid: false, normalized, message: `${sku.name} serials look like ${sku.serialFormat}; "${normalized}" does not match.` };
    }
  } catch {
    // A broken pattern in the catalogue used to accept anything, which is exactly how
    // an untraceable asset gets into the register. Refuse and ask for the fix.
    return { valid: false, normalized, message: `${sku.name} has an invalid serial pattern in the catalogue; correct it before intake.` };
  }
  return { valid: true, normalized, message: `${sku.name} serial accepted.` };
}

const FLEET_FLOW: Record<UnitStatus, UnitStatus[]> = {
  IN_STOCK: ['ASSIGNED', 'ACTIVE', 'RMA', 'RETIRED', 'LOST'],
  ASSIGNED: ['ACTIVE', 'IN_STOCK', 'OFFLINE', 'FAULT', 'RMA', 'RETIRED', 'LOST'],
  ACTIVE: ['OFFLINE', 'FAULT', 'ASSIGNED', 'RMA', 'RETIRED', 'LOST'],
  OFFLINE: ['ACTIVE', 'FAULT', 'RMA', 'RETIRED', 'ASSIGNED'],
  FAULT: ['ACTIVE', 'RMA', 'RETIRED'],
  RMA: ['ACTIVE', 'ASSIGNED', 'RETIRED', 'LOST'],
  RETIRED: [],
  LOST: ['RMA', 'RETIRED'],
};

export function canTransitionUnit(from: string | null | undefined, to: string): boolean {
  const key = String(from || 'IN_STOCK').toUpperCase() as UnitStatus;
  const next = String(to || '').toUpperCase() as UnitStatus;
  if (!UNIT_STATUSES.includes(next)) return false;
  if (key === next) return true;
  return (FLEET_FLOW[key] || []).includes(next);
}

export interface WarrantyState {
  covered: boolean;
  expiresAt: Date | null;
  daysRemaining: number;
  monthsRemaining: number;
  basis: string;
  leaseActive: boolean;
  monthlyCost: number;
}

/** Warranty runs from activation when known, else from provisioning/intake. */
export function warrantyState(unit: { activatedAt?: Date | string | null; provisionedAt?: Date | string | null; createdAt?: Date | string | null; warrantyEndsAt?: Date | string | null; leased?: boolean | null; monthlyFee?: number | string | null; }, sku: DeviceSku | null, opts: { now?: Date; months?: number | string | null } = {}): WarrantyState {
  const now = opts.now || new Date();
  // `??` rather than `||`: a SKU that legitimately carries no warranty (the
  // phone-as-terminal entry has no asset to warrant) must not inherit twelve months.
  const monthsRaw = Number(opts.months != null && opts.months !== '' ? opts.months : (sku?.warrantyMonths != null ? sku.warrantyMonths : 12));
  const months = Number.isFinite(monthsRaw) ? Math.max(0, Math.round(monthsRaw)) : 12;
  const explicit = unit.warrantyEndsAt ? new Date(unit.warrantyEndsAt as any) : null;
  const start = unit.activatedAt ? new Date(unit.activatedAt as any) : unit.provisionedAt ? new Date(unit.provisionedAt as any) : unit.createdAt ? new Date(unit.createdAt as any) : null;
  const expiresAt = explicit && Number.isFinite(explicit.getTime()) ? explicit : start && Number.isFinite(start.getTime()) ? new Date(start.getTime() + months * 30.44 * 86400000) : null;
  const daysRemaining = expiresAt ? Math.round((expiresAt.getTime() - now.getTime()) / 86400000) : 0;
  const leased = Boolean(unit.leased);
  return {
    covered: leased ? true : daysRemaining > 0,
    expiresAt,
    daysRemaining,
    monthsRemaining: round2(daysRemaining / 30.44),
    basis: leased ? 'Leased: vendor maintains the asset' : explicit ? 'Recorded warranty end' : start ? `${months} months from ${unit.activatedAt ? 'activation' : unit.provisionedAt ? 'provisioning' : 'intake'}` : 'No dates recorded',
    leaseActive: leased,
    monthlyCost: round2(Number(unit.monthlyFee ?? sku?.monthlyLease ?? 0) || 0),
  };
}

export type DeviceHealth = 'ONLINE' | 'STALE' | 'OFFLINE' | 'NEVER_SEEN' | 'DEAD';

export interface DeviceHealthView {
  health: DeviceHealth;
  minutesSinceSeen: number | null;
  batteryPercent: number | null;
  lowBattery: boolean;
  actionable: string | null;
}

/** Heartbeat age drives the fleet board: stale is a warning, dead is a truck roll. */
export function deviceHealth(unit: { lastSeenAt?: Date | string | null; batteryPercent?: number | null; status?: string | null }, opts: { now?: Date; staleMinutes?: number; offlineMinutes?: number; deadMinutes?: number; lowBatteryPercent?: number } = {}): DeviceHealthView {
  const now = opts.now || new Date();
  const stale = Math.max(1, Math.round(Number(opts.staleMinutes) || HEARTBEAT_STALE_MINUTES));
  const offline = Math.max(stale + 1, Math.round(Number(opts.offlineMinutes) || stale * 4));
  const dead = Math.max(offline + 1, Math.round(Number(opts.deadMinutes) || 24 * 60));
  const seen = unit.lastSeenAt ? new Date(unit.lastSeenAt as any).getTime() : 0;
  const battery = unit.batteryPercent == null ? null : Number(unit.batteryPercent);
  const lowBattery = battery != null && Number.isFinite(battery) && battery <= Math.round(Number(opts.lowBatteryPercent) || 15);

  if (!seen || !Number.isFinite(seen)) {
    return { health: 'NEVER_SEEN', minutesSinceSeen: null, batteryPercent: battery, lowBattery, actionable: 'Device has never checked in: verify provisioning and network keys.' };
  }
  const minutes = Math.max(0, Math.round((now.getTime() - seen) / 60000));
  let health: DeviceHealth = 'ONLINE';
  if (minutes > dead) health = 'DEAD';
  else if (minutes > offline) health = 'OFFLINE';
  else if (minutes > stale) health = 'STALE';
  const status = String(unit.status || '').toUpperCase();
  const flaggedFault = status === 'FAULT' && health === 'ONLINE';
  if (flaggedFault) health = 'STALE';
  const actionable = health === 'ONLINE'
    ? (lowBattery ? `Battery at ${battery}% — charge before service.` : null)
    : health === 'STALE'
      ? flaggedFault
        // The device is checking in fine; the lane says it is broken. Telling the
        // operator to "check power and Wi-Fi" sends them to the wrong problem.
        ? 'Device is flagged FAULT: raise a fault ticket or swap the unit.'
        : `No heartbeat for ${minutes} min; check power and Wi-Fi at the lane.`
      : health === 'OFFLINE'
        ? `Offline ${Math.round(minutes / 60)} h: raise a fault ticket or reassign the lane.`
        : 'Device lost for over a day; open an RMA or mark it LOST.';
  return { health, minutesSinceSeen: minutes, batteryPercent: battery, lowBattery, actionable };
}

export interface FleetSummary {
  total: number;
  byStatus: Record<string, number>;
  byModel: Record<string, number>;
  online: number;
  stale: number;
  offline: number;
  dead: number;
  neverSeen: number;
  utilization: number;
  needsAttention: { id: string; serial: string; issue: string }[];
  outOfWarranty: number;
  warrantyExpiring: number;
  leaseMonthlyCost: number;
  ptsExpiring: { code: string; name: string; expiresAt: string | null }[];
}

export function fleetSummary(units: { id: string; modelCode?: string | null; serial?: string | null; status?: string | null; lastSeenAt?: Date | string | null; batteryPercent?: number | null; activatedAt?: Date | string | null; warrantyEndsAt?: Date | string | null; leased?: boolean | null; monthlyFee?: number | null; provisionedAt?: Date | string | null; createdAt?: Date | string | null }[], opts: { now?: Date; catalogue?: DeviceSku[]; expiringDays?: number } = {}): FleetSummary {
  const now = opts.now || new Date();
  const catalogue = opts.catalogue || seedDeviceCatalogue();
  const expiringDays = Math.max(1, Math.round(Number(opts.expiringDays) || 60));
  const byStatus: Record<string, number> = {};
  const byModel: Record<string, number> = {};
  const needsAttention: FleetSummary['needsAttention'] = [];
  let online = 0;
  let stale = 0;
  let offline = 0;
  let dead = 0;
  let neverSeen = 0;
  let outOfWarranty = 0;
  let warrantyExpiring = 0;
  let leaseMonthlyCost = 0;

  for (const unit of units || []) {
    const status = String(unit.status || 'IN_STOCK').toUpperCase();
    byStatus[status] = (byStatus[status] || 0) + 1;
    const model = String(unit.modelCode || 'UNKNOWN').toUpperCase();
    byModel[model] = (byModel[model] || 0) + 1;
    const health = deviceHealth(unit, { now });
    if (health.health === 'ONLINE') online += 1;
    else if (health.health === 'STALE') stale += 1;
    else if (health.health === 'OFFLINE') offline += 1;
    else if (health.health === 'DEAD') dead += 1;
    else neverSeen += 1;
    if (health.actionable && ['ACTIVE', 'ASSIGNED', 'OFFLINE', 'FAULT'].includes(status)) {
      needsAttention.push({ id: unit.id, serial: String(unit.serial || ''), issue: health.actionable });
    }
    const sku = findSku(model, catalogue);
    const warranty = warrantyState(unit, sku, { now });
    if (['ACTIVE', 'ASSIGNED', 'OFFLINE', 'FAULT'].includes(status)) {
      if (!warranty.covered && !warranty.leaseActive) outOfWarranty += 1;
      else if (warranty.expiresAt && warranty.daysRemaining <= expiringDays) warrantyExpiring += 1;
    }
    if (warranty.leaseActive) leaseMonthlyCost = round2(leaseMonthlyCost + warranty.monthlyCost);
  }

  const deployable = (byStatus.ACTIVE || 0) + (byStatus.ASSIGNED || 0) + (byStatus.OFFLINE || 0) + (byStatus.FAULT || 0);
  const ptsExpiring = catalogue
    .filter((sku) => sku.ptsExpiresAt && new Date(sku.ptsExpiresAt).getTime() - now.getTime() < PTS_HORIZON_DAYS * 86400000)
    .map((sku) => ({ code: sku.code, name: sku.name, expiresAt: sku.ptsExpiresAt ?? null }));

  return {
    total: (units || []).length,
    byStatus,
    byModel,
    online,
    stale,
    offline,
    dead,
    neverSeen,
    utilization: deployable ? round2(((byStatus.ACTIVE || 0) / deployable) * 100) : 0,
    needsAttention,
    outOfWarranty,
    warrantyExpiring,
    leaseMonthlyCost,
    ptsExpiring,
  };
}

export interface RmaPolicy {
  advanceExchange: boolean;
  chargeable: boolean;
  fee: number;
  shipByHours: number;
  disposition: string;
  escalation: string | null;
  requiresEvidence: string[];
  note: string;
}

/**
 * What the vendor will do, and what it will charge.
 *
 * Suspected tamper never goes down the normal path: the device is quarantined and
 * the cardholder-data flow is treated as compromised, because a skimmer overlaid
 * on a terminal at a busy lane is a breach-notification event, not a swap.
 */
export function rmaPolicyFor(input: { reason?: unknown; covered?: boolean | null; leased?: boolean | null; msrp?: number | null; fee?: number | null; ageDays?: number | null }, opts: { replacementFeePercent?: number } = {}): RmaPolicy {
  const reason = String(input.reason || 'READER_FAULT').toUpperCase() as RmaReason;
  const covered = input.covered !== false;
  const leased = Boolean(input.leased);
  const msrp = round2(Number(input.msrp) || 0);
  const feePercent = Number(opts.replacementFeePercent) > 0 ? Number(opts.replacementFeePercent) : 100;
  const chargeOut = round2((msrp * feePercent) / 100);
  // An explicit vendor quote always beats the MSRP estimate: "we will charge you
  // $40 for the lost reader" must be what the ticket says, not what the maths guesses.
  const override = Number(input.fee) > 0 ? round2(Number(input.fee)) : null;

  if (reason === 'SUSPECTED_TAMPER') {
    return {
      advanceExchange: false, chargeable: false, fee: 0, shipByHours: 0, disposition: 'TERMINATED',
      escalation: TAMPER_ESCALATION,
      requiresEvidence: ['PHOTO_OF_DEVICE', 'PHOTO_OF_TAMPER_EVIDENCE', 'LANE_CCTV_OR_INCIDENT_LOG', 'LAST_24H_TRANSACTION_LIST'],
      note: 'Quarantine the device, do not ship it back through normal channels, and open a PCI-DSS incident record. Replace with a fresh, key-injected unit.',
    };
  }
  if (reason === 'LOST') {
    return { advanceExchange: false, chargeable: true, fee: override ?? chargeOut, shipByHours: ADVANCE_SHIP_HOURS * 2, disposition: 'REPLACED', escalation: null, requiresEvidence: ['POLICE_OR_INCIDENT_REPORT', 'LAST_SEEN_HEARTBEAT'], note: leased ? 'Leased asset: billed at the lease loss fee — the vendor owns the hardware, so it is never bought out at MSRP.' : 'Lost/stolen assets are charged at replacement cost unless the lease includes loss cover.' };
  }
  if (reason === 'END_OF_SUPPORT') {
    return { advanceExchange: false, chargeable: false, fee: 0, shipByHours: 0, disposition: 'RETIRED', escalation: null, requiresEvidence: ['FIRMWARE_VERSION', 'PTS_STATUS'], note: 'Not repairable: retire the unit and re-assign the lane to a supported SKU.' };
  }
  if (reason === 'DAMAGE') {
    return covered || leased
      ? { advanceExchange: false, chargeable: false, fee: 0, shipByHours: ADVANCE_SHIP_HOURS * 3, disposition: 'REPAIRED', escalation: null, requiresEvidence: ['PHOTO_OF_DAMAGE'], note: 'Accidental damage is usually excluded from warranty; charged or waived at the vendor\'s discretion.' }
      : { advanceExchange: false, chargeable: true, fee: override ?? chargeOut, shipByHours: ADVANCE_SHIP_HOURS * 3, disposition: 'REPAIRED', escalation: null, requiresEvidence: ['PHOTO_OF_DAMAGE'], note: 'Out-of-warranty damage: replacement is chargeable.' };
  }
  const advance = leased || covered;
  return {
    advanceExchange: advance,
    chargeable: !covered && !leased,
    fee: covered || leased ? 0 : (override ?? chargeOut),
    shipByHours: ADVANCE_SHIP_HOURS,
    disposition: reason === 'BATTERY' || reason === 'SCREEN' ? 'REPLACED' : 'REPAIRED',
    escalation: null,
    requiresEvidence: reason === 'NETWORK' ? ['WIFI_DIAGNOSTIC', 'PING_TRACE'] : reason === 'NO_POWER' ? ['CHARGER_SWAPPED', 'OUTLET_TESTED'] : ['READER_LOG', 'FAILED_TRANSACTION_IDS'],
    note: advance ? 'Advance exchange: ship the replacement first, the fault unit is due back inside the return window.' : 'Return-to-base: the replacement ships once the fault unit is received.',
  };
}

export interface RmaTimeline {
  openedAt: Date | null;
  shipBy: Date | null;
  dueBackBy: Date | null;
  overdue: boolean;
  breachedReturn: boolean;
  hoursOpen: number;
  slaLabel: string;
}

export function rmaTimeline(input: { openedAt?: Date | string | null; shipBy?: Date | string | null; receivedAt?: Date | string | null; resolvedAt?: Date | string | null; status?: string | null; advanceExchange?: boolean | null }, opts: { now?: Date; returnDays?: number } = {}): RmaTimeline {
  const now = opts.now || new Date();
  const openedAt = input.openedAt ? new Date(input.openedAt as any) : null;
  const hoursOpen = openedAt && Number.isFinite(openedAt.getTime()) ? round2((now.getTime() - openedAt.getTime()) / 3600000) : 0;
  const shipBy = input.shipBy ? new Date(input.shipBy as any) : openedAt ? new Date(openedAt.getTime() + ADVANCE_SHIP_HOURS * 3600000) : null;
  const returnDays = Math.max(1, Math.round(Number(opts.returnDays) || 14));
  const closed = ['RESOLVED', 'REPLACED', 'DENIED'].includes(String(input.status || '').toUpperCase());
  const dueBackBy = input.advanceExchange && shipBy ? new Date(shipBy.getTime() + returnDays * 86400000) : null;
  return {
    openedAt,
    shipBy,
    dueBackBy,
    overdue: !closed && shipBy ? now.getTime() > shipBy.getTime() : false,
    breachedReturn: dueBackBy && !input.receivedAt ? now.getTime() > dueBackBy.getTime() : false,
    hoursOpen,
    slaLabel: closed ? 'Closed' : hoursOpen <= ADVANCE_SHIP_HOURS ? 'Within SLA' : hoursOpen <= ADVANCE_SHIP_HOURS * 3 ? 'Aging' : 'Breached',
  };
}

/**
 * Choose a spare to swap in.
 *
 * Same model first — a lane trained on a P400 does not want an A920 mid-service —
 * then the closest unit that is actually sitting on a shelf. An unassigned spare at
 * the failed lane beats one that is in service somewhere else, because pulling an
 * ACTIVE terminal off a working lane turns one outage into two.
 */
export function pickReplacement(spareUnits: { id: string; modelCode?: string | null; status?: string | null; locationId?: string | null; lastSeenAt?: Date | string | null }[], failed: { modelCode?: string | null; locationId?: string | null }): { unitId: string; basis: string } | null {
  const pool = (spareUnits || []).filter((u) => ['IN_STOCK', 'ASSIGNED', 'ACTIVE'].includes(String(u.status || 'IN_STOCK').toUpperCase()));
  if (!pool.length) return null;
  const shelfRank = (u: (typeof pool)[number]) =>
    (String(u.status || 'IN_STOCK').toUpperCase() === 'IN_STOCK' ? 0 : String(u.status || '').toUpperCase() === 'ASSIGNED' ? 1 : 2)
    + (failed.locationId && u.locationId === failed.locationId ? 0 : 3);
  const nearest = (list: typeof pool) => [...list].sort((a, b) => shelfRank(a) - shelfRank(b))[0];
  const onSite = (u: (typeof pool)[number]) => Boolean(failed.locationId && u.locationId === failed.locationId);
  const describe = (u: (typeof pool)[number], modelMatch: boolean) => {
    const model = modelMatch ? 'Same model' : 'Different model';
    const place = onSite(u) ? 'already on site' : String(u.status || 'IN_STOCK').toUpperCase() === 'IN_STOCK' ? 'on the shelf' : 'in service at another lane';
    return `${model}, ${place}.`;
  };
  const sameModel = nearest(pool.filter((u) => String(u.modelCode || '').toUpperCase() === String(failed.modelCode || '').toUpperCase()));
  if (sameModel) return { unitId: sameModel.id, basis: describe(sameModel, true) };
  const sameLocation = nearest(pool.filter((u) => onSite(u)));
  if (sameLocation) return { unitId: sameLocation.id, basis: describe(sameLocation, false) };
  // Nothing matches and nothing is on site: still rank the pool, because offering a
  // shelf spare ahead of a live lane is the whole point of the exercise.
  const lastResort = nearest(pool);
  return { unitId: lastResort.id, basis: `${describe(lastResort, false)}${onSite(lastResort) ? '' : ' Ship to site.'}` };
}

/** Key-injection ceremony state — a terminal without keys cannot take a card. */
export function keyInjectionState(unit: { publicKeyRef?: string | null; provisionedAt?: Date | string | null; firmware?: string | null }): { ready: boolean; message: string; nextAction: string | null } {
  const ref = String(unit.publicKeyRef || '').trim();
  if (!ref) {
    return { ready: false, message: 'No DUKPT/PGP key-injection ceremony recorded for this device.', nextAction: 'Run key injection at the KIF or through the vendor portal, then record the ceremony reference.' };
  }
  if (!unit.provisionedAt) return { ready: false, message: 'Keys injected but the device was never provisioned to a location.', nextAction: 'Provision the terminal and pair it with the register.' };
  return { ready: true, message: `Key ceremony recorded (${ref.slice(0, 12)}…).`, nextAction: unit.firmware ? null : 'Record the firmware version for PCI attestation.' };
}

/** Is the deployed firmware behind what the vendor has released? */
export function firmwareState(unit: { firmware?: string | null }, latest: string | null | undefined): { current: string | null; latest: string | null; behind: boolean; note: string } {
  const current = String(unit.firmware || '').trim() || null;
  const target = String(latest || '').trim() || null;
  if (!current) return { current, latest: target, behind: false, note: 'Firmware version not reported by the device.' };
  if (!target) return { current, latest: target, behind: false, note: 'No reference firmware on record.' };
  const parse = (value: string) => value.split(/[.\-_]/).map((part) => Number(part)).filter((part) => Number.isFinite(part));
  const a = parse(current);
  const b = parse(target);
  let behind = false;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const left = a[i] ?? 0;
    const right = b[i] ?? 0;
    if (left < right) { behind = true; break; }
    if (left > right) break;
  }
  return { current, latest: target, behind, note: behind ? `Upgrade available: ${current} → ${target}.` : 'Firmware is current.' };
}

/** Total cost of owning the fleet over a horizon, lease vs buy made explicit. */
export function fleetCost(units: { leased?: boolean | null; monthlyFee?: number | null; modelCode?: string | null }[], opts: { months?: number; catalogue?: DeviceSku[] } = {}) {
  const months = Math.max(1, Math.round(Number(opts.months) || 12));
  const catalogue = opts.catalogue || seedDeviceCatalogue();
  let lease = 0;
  let purchased = 0;
  let rentedPurchase = 0;
  let monthlyLease = 0;
  let owned = 0;
  let rented = 0;
  for (const unit of units || []) {
    const sku = findSku(unit.modelCode, catalogue);
    if (unit.leased) {
      rented += 1;
      monthlyLease = round2(monthlyLease + (Number(unit.monthlyFee) || sku?.monthlyLease || 0));
      rentedPurchase = round2(rentedPurchase + (sku?.msrp || 0));
      lease = round2(lease + (Number(unit.monthlyFee) || sku?.monthlyLease || 0) * months);
    } else {
      owned += 1;
      purchased = round2(purchased + (sku?.msrp || 0));
    }
  }
  // Break-even has to compare the same devices: how many months of leasing the
  // rented cohort costs what buying that cohort outright would have cost. Mixing the
  // lease spend of two units against the purchase price of a third answers nothing.
  return {
    months,
    units: (units || []).length,
    owned,
    rented,
    lease,
    purchased,
    rentedPurchase,
    monthlyLease,
    breakEvenMonths: monthlyLease > 0 && rentedPurchase > 0 ? round2(rentedPurchase / monthlyLease) : null,
  };
}

/** Serials the merchant sent for intake, pre-checked before they hit the DB. */
export function intakeReport(input: { code?: unknown; serials: unknown[] }, opts: { catalogue?: DeviceSku[]; existing?: string[] } = {}): { valid: string[]; invalid: { serial: string; message: string }[]; duplicates: string[] } {
  const existing = new Set((opts.existing || []).map((s) => normalizeSerial(s)));
  const seen = new Set<string>();
  const valid: string[] = [];
  const invalid: { serial: string; message: string }[] = [];
  const duplicates: string[] = [];
  for (const raw of input.serials || []) {
    const result = validateSerial({ code: input.code, serial: raw }, opts);
    if (!result.valid) {
      invalid.push({ serial: normalizeSerial(raw), message: result.message });
      continue;
    }
    if (existing.has(result.normalized) || seen.has(result.normalized)) {
      duplicates.push(result.normalized);
      continue;
    }
    seen.add(result.normalized);
    valid.push(result.normalized);
  }
  return { valid, invalid, duplicates };
}
