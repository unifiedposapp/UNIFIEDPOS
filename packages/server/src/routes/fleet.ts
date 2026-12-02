// ─── TERMINAL DEVICE FLEET ────────────────────────────────────────────────────
// Clover, Square, Stax and Chase all ship or manage hardware, and the operational
// question a merchant asks is mundane but answerable only with a fleet table: which
// reader is at lane 4, is it online, whose keys are in it, is it still under
// warranty, and what happens when it dies. This route owns the SKU catalogue, the
// units, the intake ceremony, the heartbeat, the key-injection state and the RMA
// exchange. The rules live in services/terminalFleet.ts — including the one that
// matters most: a suspected tamper is a PCI incident, not a swap.
// Mounted at /api/fleet and /api/v1/fleet.

import { Router, Response } from 'express';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { prisma } from '../db/client.js';
import { AuthRequest, authMiddleware, requireRole } from '../middleware/auth.js';
import { validateRequest, handleError, HttpError } from '../middleware/error.js';
import { createAuditEvent } from '../utils/audit.js';
import { emitEvent } from '../services/eventBus.js';
import {
  ADVANCE_SHIP_HOURS,
  CONNECTIVITIES,
  FORM_FACTORS,
  HEARTBEAT_STALE_MINUTES,
  RMA_REASONS,
  UNIT_STATUSES,
  canTransitionUnit,
  deviceHealth,
  findSku,
  firmwareState,
  fleetCost,
  fleetSummary,
  intakeReport,
  keyInjectionState,
  normalizeSerial,
  pickReplacement,
  rmaPolicyFor,
  rmaTimeline,
  seedDeviceCatalogue,
  validateSerial,
  warrantyState,
  type Connectivity,
  type DeviceSku,
  type FormFactor,
} from '../services/terminalFleet.js';

const router = Router();

const money = (value: unknown): number => Math.round((Number(value) || 0) * 100) / 100;
const envNum = (key: string, fallback: number): number => {
  const raw = process.env[key];
  const value = raw == null || raw === '' ? NaN : Number(raw);
  return Number.isFinite(value) ? value : fallback;
};

/** Fleet policy: how long before a silent device counts as gone, and what a swap costs. */
function fleetPolicy() {
  return {
    staleMinutes: Math.max(1, Math.trunc(envNum('FLEET_STALE_MINUTES', HEARTBEAT_STALE_MINUTES))),
    offlineMinutes: Math.max(1, Math.trunc(envNum('FLEET_OFFLINE_MINUTES', HEARTBEAT_STALE_MINUTES * 4))),
    deadMinutes: Math.max(1, Math.trunc(envNum('FLEET_DEAD_MINUTES', HEARTBEAT_STALE_MINUTES * 24 * 7))),
    lowBatteryPercent: Math.max(0, Math.trunc(envNum('FLEET_LOW_BATTERY_PERCENT', 20))),
    returnDays: Math.max(1, Math.trunc(envNum('FLEET_RMA_RETURN_DAYS', 14))),
    replacementFeePercent: envNum('FLEET_REPLACEMENT_FEE_PERCENT', 100),
    // Contract term, not an operator knob: advance-exchange replacements ship inside this.
    advanceShipHours: ADVANCE_SHIP_HOURS,
  };
}

/** TerminalModel rows are loose strings and Decimals; the maths wants its own types. */
const toSku = (row: Record<string, any>): DeviceSku => ({
  code: String(row.code),
  vendor: String(row.vendor),
  name: String(row.name),
  formFactor: String(row.formFactor || 'SMART_TERMINAL') as FormFactor,
  connectivity: ((row.connectivity as string[] | null) ?? []) as Connectivity[],
  os: row.os ?? null,
  contactless: Boolean(row.contactless),
  pinPad: Boolean(row.pinPad),
  checkedBalance: Boolean(row.checkedBalance),
  p2pe: Boolean(row.p2pe),
  ptsVersion: row.ptsVersion ?? null,
  serialFormat: String(row.serialFormat || ''),
  msrp: row.msrp == null ? null : money(row.msrp),
  monthlyLease: row.monthlyLease == null ? null : money(row.monthlyLease),
  warrantyMonths: Number(row.warrantyMonths) || 12,
  supportedAcquirers: (row.supportedAcquirers as string[] | null) ?? [],
  documentationUrl: row.documentationUrl ?? null,
});

/** Decimals flattened, so warranty/cost maths and the JSON contract both stay numeric. */
const toUnitRow = <T extends Record<string, any>>(row: T) => ({
  ...row,
  monthlyFee: money(row.monthlyFee),
  batteryPercent: row.batteryPercent == null ? null : Number(row.batteryPercent),
});

async function loadCatalogue(): Promise<DeviceSku[]> {
  const rows = await prisma.terminalModel.findMany({ orderBy: { code: 'asc' } });
  return rows.length ? rows.map(toSku) : seedDeviceCatalogue();
}

/**
 * The newest firmware actually seen in the fleet for each model. "Latest" is
 * measured against devices the merchant owns, not against a vendor feed we do not
 * have: claiming a device is behind a release we cannot verify would be theatre.
 */
function latestFirmware(rows: Array<Record<string, any>>): Map<string, string> {
  const map = new Map<string, string>();
  for (const row of [...rows].sort((a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime())) {
    const code = String(row.modelCode || '').toUpperCase();
    const firmware = String(row.firmware || '').trim();
    if (code && firmware && !map.has(code)) map.set(code, firmware);
  }
  return map;
}

function newCaseNumber(): string {
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  return `RMA-${stamp}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

const skuOf = (catalogue: DeviceSku[], code: unknown) => findSku(code, catalogue) || findSku(code, seedDeviceCatalogue());

// ─── SKU CATALOGUE ───────────────────────────────────────────────────────────

// GET /api/fleet/models
router.get('/models', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const catalogue = await loadCatalogue();
    const counts = await prisma.terminalUnit.groupBy({ by: ['modelCode'], where: { organizationId: req.user!.organizationId! }, _count: { _all: true } });
    res.json({
      success: true,
      data: {
        models: catalogue.map((sku) => ({ ...sku, owned: counts.find((c) => String(c.modelCode).toUpperCase() === sku.code.toUpperCase())?._count._all ?? 0 })),
        formFactors: FORM_FACTORS,
        connectivity: CONNECTIVITIES,
        statuses: UNIT_STATUSES,
        note: 'SOFTSPACE entries are phone-as-terminal: no serial, no P2PE attestation from us. Tap to Pay on iPhone/Android needs the vendor native SDK and licence.',
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// POST /api/fleet/models/sync — install/refresh the shipped SKU list
router.post('/models/sync', authMiddleware, requireRole('SUPER_ADMIN'), async (_req: AuthRequest, res: Response) => {
  try {
    const seed = seedDeviceCatalogue();
    for (const sku of seed) {
      await prisma.terminalModel.upsert({
        where: { code: sku.code },
        update: {
          vendor: sku.vendor,
          name: sku.name,
          formFactor: sku.formFactor,
          connectivity: sku.connectivity,
          os: sku.os ?? null,
          contactless: sku.contactless,
          pinPad: sku.pinPad,
          checkedBalance: sku.checkedBalance,
          p2pe: sku.p2pe,
          ptsVersion: sku.ptsVersion ?? null,
          serialFormat: sku.serialFormat,
          msrp: sku.msrp ?? null,
          monthlyLease: sku.monthlyLease ?? null,
          warrantyMonths: sku.warrantyMonths,
          supportedAcquirers: sku.supportedAcquirers,
          documentationUrl: sku.documentationUrl ?? null,
        },
        create: {
          code: sku.code,
          vendor: sku.vendor,
          name: sku.name,
          formFactor: sku.formFactor,
          connectivity: sku.connectivity,
          os: sku.os ?? null,
          contactless: sku.contactless,
          pinPad: sku.pinPad,
          checkedBalance: sku.checkedBalance,
          p2pe: sku.p2pe,
          ptsVersion: sku.ptsVersion ?? null,
          serialFormat: sku.serialFormat,
          msrp: sku.msrp ?? null,
          monthlyLease: sku.monthlyLease ?? null,
          warrantyMonths: sku.warrantyMonths,
          supportedAcquirers: sku.supportedAcquirers,
          documentationUrl: sku.documentationUrl ?? null,
        },
      });
    }
    res.json({ success: true, data: { synced: seed.length } });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── SUMMARY ─────────────────────────────────────────────────────────────────

// GET /api/fleet/summary — the fleet as one picture, cost included
router.get('/summary', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const policy = fleetPolicy();
    const [rows, catalogue] = await Promise.all([prisma.terminalUnit.findMany({ where: { organizationId } }), loadCatalogue()]);
    const units = rows.map(toUnitRow);
    res.json({
      success: true,
      data: {
        summary: fleetSummary(units, { catalogue, expiringDays: Math.max(1, Number(req.query.expiringDays) || 60) }),
        cost: fleetCost(units, { catalogue, months: Math.max(1, Number(req.query.months) || 12) }),
        policy,
        unregisteredModels: [...new Set(units.map((u) => String(u.modelCode || '').toUpperCase()).filter((code) => code && !skuOf(catalogue, code)))],
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// ─── UNITS ───────────────────────────────────────────────────────────────────

// GET /api/fleet?status=&locationId=&modelCode=
router.get('/', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const policy = fleetPolicy();
    const where: Record<string, unknown> = { organizationId };
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    if (req.query.locationId) where.locationId = String(req.query.locationId);
    if (req.query.modelCode) where.modelCode = String(req.query.modelCode).toUpperCase();
    const rows = await prisma.terminalUnit.findMany({ where, orderBy: { createdAt: 'desc' }, take: Math.min(500, Number(req.query.limit) || 200) });
    const catalogue = await loadCatalogue();
    const latest = latestFirmware(rows);
    res.json({
      success: true,
      data: rows.map((row) => {
        const unit = toUnitRow(row);
        const sku = skuOf(catalogue, unit.modelCode);
        return { ...unit, modelName: sku?.name ?? unit.modelCode, health: deviceHealth(unit, policy), keys: keyInjectionState(unit), firmware: firmwareState(unit, latest.get(String(unit.modelCode || '').toUpperCase()) ?? null) };
      }),
    });
  } catch (error) {
    handleError(error, res);
  }
});

const unitSchema = z.object({
  modelCode: z.string().min(2).max(40),
  serial: z.string().min(4).max(64),
  assetTag: z.string().max(60).nullable().optional(),
  locationId: z.string().nullable().optional(),
  registerId: z.string().nullable().optional(),
  publicKeyRef: z.string().max(120).nullable().optional(),
  firmware: z.string().max(40).nullable().optional(),
  leased: z.boolean().optional(),
  monthlyFee: z.number().min(0).max(10000).optional(),
  warrantyEndsAt: z.coerce.date().nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
});

// POST /api/fleet — register a device the merchant now owns
router.post('/', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(unitSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof unitSchema>;
    const catalogue = await loadCatalogue();
    const sku = skuOf(catalogue, body.modelCode);
    if (!sku) throw new HttpError(422, `Unknown terminal model "${body.modelCode}". Sync the catalogue or pick a supported SKU.`);
    const serial = validateSerial({ code: body.modelCode, serial: body.serial }, { catalogue });
    if (!serial.valid) throw new HttpError(422, `${serial.message} (got "${body.serial}")`);
    const clash = await prisma.terminalUnit.findFirst({ where: { serial: serial.normalized } });
    if (clash) throw new HttpError(422, `Serial ${serial.normalized} is already registered${clash.organizationId === organizationId ? ' to this business' : ''}.`);
    if (body.locationId) {
      const location = await prisma.location.findFirst({ where: { id: body.locationId, organizationId }, select: { id: true } });
      if (!location) throw new HttpError(422, 'That location belongs to another business or does not exist.');
    }
    const created = await prisma.terminalUnit.create({
      data: {
        organizationId,
        modelCode: sku.code,
        serial: serial.normalized,
        assetTag: body.assetTag ?? null,
        locationId: body.locationId ?? null,
        registerId: body.registerId ?? null,
        publicKeyRef: body.publicKeyRef ?? null,
        firmware: body.firmware ?? null,
        leased: body.leased ?? false,
        monthlyFee: body.monthlyFee ?? sku.monthlyLease ?? 0,
        warrantyEndsAt: body.warrantyEndsAt ?? null,
        notes: body.notes ?? null,
        status: 'IN_STOCK',
        provisionedAt: body.publicKeyRef ? new Date() : null,
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'TERMINAL_REGISTERED',
      resourceType: 'TERMINAL_UNIT',
      resourceId: created.id,
      newValue: { modelCode: created.modelCode, serial: created.serial, leased: created.leased, keyCeremony: Boolean(created.publicKeyRef) },
    });
    res.status(201).json({
      success: true,
      data: toUnitRow(created),
      warnings: [
        serial.message,
        ...(!created.publicKeyRef ? ['No key-injection ceremony recorded: this device cannot take a card until one is.'] : []),
        ...(sku.p2pe === false ? ['This SKU is not P2PE-approved: PCI scope for the merchant is wider.'] : []),
      ],
    });
  } catch (error) {
    handleError(error, res);
  }
});

const intakeSchema = z.object({
  modelCode: z.string().min(2).max(40),
  serials: z.array(z.string().max(64)).min(1).max(500),
});

// POST /api/fleet/intake — a pallet arrives: check the serials before registering any
router.post('/intake', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(intakeSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof intakeSchema>;
    const catalogue = await loadCatalogue();
    const owned = await prisma.terminalUnit.findMany({ where: { serial: { in: body.serials.map((s) => normalizeSerial(s)) } }, select: { serial: true, organizationId: true } });
    const report = intakeReport({ code: body.modelCode, serials: body.serials }, { catalogue, existing: owned.map((o) => o.serial) });
    res.json({
      success: true,
      data: {
        ...report,
        foreignSerials: owned.filter((o) => o.organizationId !== organizationId).map((o) => o.serial),
        registerable: report.valid.length,
        note: report.valid.length ? 'Register them with POST /api/fleet per serial, or pass the list to the receiving script.' : 'Nothing in this shipment is registerable.',
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/fleet/rma — every exchange case with its SLA clock
router.get('/rma', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const policy = fleetPolicy();
    const where: Record<string, unknown> = { organizationId };
    if (req.query.status) where.status = String(req.query.status).toUpperCase();
    const cases = await prisma.rmaCase.findMany({ where, orderBy: { openedAt: 'desc' }, take: 200 });
    const units = await prisma.terminalUnit.findMany({ where: { id: { in: [...new Set(cases.map((c) => c.unitId))] } } });
    res.json({
      success: true,
      data: cases.map((row) => {
        const unit = units.find((u) => u.id === row.unitId);
        return {
          ...row,
          fee: money(row.fee),
          serial: unit?.serial ?? null,
          modelCode: unit?.modelCode ?? null,
          timeline: rmaTimeline(row, { returnDays: policy.returnDays }),
        };
      }),
      reasons: RMA_REASONS,
      policy,
    });
  } catch (error) {
    handleError(error, res);
  }
});

const heartbeatSchema = z.object({
  serial: z.string().max(64).optional(),
  batteryPercent: z.number().min(0).max(100).nullable().optional(),
  firmware: z.string().max(40).nullable().optional(),
  lastSeenAt: z.coerce.date().optional(),
  network: z.enum(['WIFI', 'ETHERNET', 'CELLULAR', 'BLUETOOTH', 'USB']).optional(),
});

// POST /api/fleet/heartbeat — the device says it is alive
router.post('/heartbeat', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER', 'CASHIER'), validateRequest(heartbeatSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const body = req.body as z.infer<typeof heartbeatSchema>;
    const unit = body.serial
      ? await prisma.terminalUnit.findFirst({ where: { organizationId, serial: normalizeSerial(body.serial) } })
      : await prisma.terminalUnit.findFirst({ where: { organizationId, id: String(req.query.unitId || '') } });
    if (!unit) return res.status(404).json({ success: false, message: 'Unknown device: pass ?unitId= or a registered serial.' });
    const updated = await prisma.terminalUnit.update({
      where: { id: unit.id },
      data: {
        lastSeenAt: body.lastSeenAt ?? new Date(),
        batteryPercent: body.batteryPercent === undefined ? unit.batteryPercent : body.batteryPercent,
        firmware: body.firmware ?? unit.firmware,
        // A device that phones in is not OFFLINE any more; anything else is left
        // alone so an RMA does not silently reopen.
        ...(unit.status === 'OFFLINE' ? { status: 'ACTIVE' } : {}),
      },
    });
    const policy = fleetPolicy();
    res.json({ success: true, data: { id: updated.id, serial: updated.serial, health: deviceHealth(toUnitRow(updated), policy), keys: keyInjectionState(updated) } });
  } catch (error) {
    handleError(error, res);
  }
});

// GET /api/fleet/:id — one unit, fully explained
router.get('/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const row = await prisma.terminalUnit.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!row) return res.status(404).json({ success: false, message: 'Terminal not found' });
    const catalogue = await loadCatalogue();
    const sku = skuOf(catalogue, row.modelCode);
    const unit = toUnitRow(row);
    const policy = fleetPolicy();
    const cases = await prisma.rmaCase.findMany({ where: { unitId: unit.id }, orderBy: { openedAt: 'desc' } });
    const spares = await prisma.terminalUnit.findMany({ where: { organizationId, status: { in: ['IN_STOCK', 'ASSIGNED', 'ACTIVE'] }, id: { not: unit.id } } });
    const latest = latestFirmware(await prisma.terminalUnit.findMany({ where: { organizationId, modelCode: unit.modelCode } }));
    res.json({
      success: true,
      data: {
        ...unit,
        sku,
        warranty: warrantyState(unit, sku, { now: new Date() }),
        health: deviceHealth(unit, policy),
        keys: keyInjectionState(unit),
        firmware: firmwareState(unit, latest.get(String(unit.modelCode || '').toUpperCase()) ?? null),
        rmaHistory: cases.map((c) => ({ ...c, fee: money(c.fee), timeline: rmaTimeline(c, { returnDays: policy.returnDays }) })),
        nextStatuses: UNIT_STATUSES.filter((next) => canTransitionUnit(unit.status, next)),
        replacement: pickReplacement(spares.map(toUnitRow), { modelCode: unit.modelCode, locationId: unit.locationId }),
      },
    });
  } catch (error) {
    handleError(error, res);
  }
});

const updateUnitSchema = unitSchema.partial().omit({ modelCode: true, serial: true });

// PUT /api/fleet/:id — move it, tag it, re-key it
router.put('/:id', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(updateUnitSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.terminalUnit.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Terminal not found' });
    const body = req.body as Partial<z.infer<typeof unitSchema>>;
    const updated = await prisma.terminalUnit.update({
      where: { id: existing.id },
      data: {
        ...(body.assetTag !== undefined ? { assetTag: body.assetTag } : {}),
        ...(body.locationId !== undefined ? { locationId: body.locationId } : {}),
        ...(body.registerId !== undefined ? { registerId: body.registerId } : {}),
        ...(body.publicKeyRef !== undefined ? { publicKeyRef: body.publicKeyRef, provisionedAt: existing.provisionedAt ?? new Date() } : {}),
        ...(body.firmware !== undefined ? { firmware: body.firmware } : {}),
        ...(body.leased !== undefined ? { leased: body.leased } : {}),
        ...(body.monthlyFee !== undefined ? { monthlyFee: body.monthlyFee } : {}),
        ...(body.warrantyEndsAt !== undefined ? { warrantyEndsAt: body.warrantyEndsAt } : {}),
        ...(body.notes !== undefined ? { notes: body.notes } : {}),
      } as Prisma.TerminalUnitUncheckedUpdateInput,
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'TERMINAL_UPDATED',
      resourceType: 'TERMINAL_UNIT',
      resourceId: existing.id,
      previousValue: { locationId: existing.locationId, registerId: existing.registerId, publicKeyRef: existing.publicKeyRef ? 'RECORDED' : null, leased: existing.leased },
      newValue: { locationId: updated.locationId, registerId: updated.registerId, publicKeyRef: updated.publicKeyRef ? 'RECORDED' : null, leased: updated.leased },
    });
    res.json({ success: true, data: toUnitRow(updated), keys: keyInjectionState(updated) });
  } catch (error) {
    handleError(error, res);
  }
});

const statusSchema = z.object({
  status: z.enum(UNIT_STATUSES as [string, ...string[]]),
  note: z.string().max(300).nullable().optional(),
});

// POST /api/fleet/:id/status — the only legal moves, per the fleet state machine
router.post('/:id/status', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(statusSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.terminalUnit.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Terminal not found' });
    const body = req.body as z.infer<typeof statusSchema>;
    if (!canTransitionUnit(existing.status, body.status)) {
      throw new HttpError(422, `Cannot move a ${existing.status} device to ${body.status}. Allowed: ${UNIT_STATUSES.filter((s) => canTransitionUnit(existing.status, s)).join(', ') || 'none'}`);
    }
    const keys = keyInjectionState(existing);
    if (body.status === 'ACTIVE' && !keys.ready) throw new HttpError(422, `Cannot activate: ${keys.message}`);
    const updated = await prisma.terminalUnit.update({
      where: { id: existing.id },
      data: {
        status: body.status,
        ...(body.status === 'ACTIVE' && !existing.activatedAt ? { activatedAt: new Date() } : {}),
        ...(body.status === 'ACTIVE' ? { lastSeenAt: new Date() } : {}),
        ...(body.note ? { notes: body.note } : {}),
      },
    });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: `TERMINAL_${body.status}`,
      resourceType: 'TERMINAL_UNIT',
      resourceId: existing.id,
      previousValue: { status: existing.status },
      newValue: { status: updated.status, note: body.note ?? null },
    });
    res.json({ success: true, data: toUnitRow(updated), warranty: warrantyState(toUnitRow(updated), skuOf(await loadCatalogue(), updated.modelCode), { now: new Date() }) });
  } catch (error) {
    handleError(error, res);
  }
});

const rmaOpenSchema = z.object({
  reason: z.enum(RMA_REASONS as [string, ...string[]]),
  symptom: z.string().max(400).nullable().optional(),
  covered: z.boolean().nullable().optional(),
  advanceExchange: z.boolean().nullable().optional(),
});

// POST /api/fleet/:id/rma — open an exchange; the policy decides cost and evidence
router.post('/:id/rma', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(rmaOpenSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const unit = await prisma.terminalUnit.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!unit) return res.status(404).json({ success: false, message: 'Terminal not found' });
    const body = req.body as z.infer<typeof rmaOpenSchema>;
    const catalogue = await loadCatalogue();
    const sku = skuOf(catalogue, unit.modelCode);
    const policy = fleetPolicy();
    const warranty = warrantyState(toUnitRow(unit), sku, { now: new Date() });
    const covered = body.covered ?? warranty.covered;
    const rma = rmaPolicyFor({
      reason: body.reason,
      covered,
      leased: unit.leased,
      msrp: sku?.msrp ?? null,
      ageDays: unit.activatedAt ? Math.round((Date.now() - new Date(unit.activatedAt).getTime()) / 86400000) : null,
    }, { replacementFeePercent: policy.replacementFeePercent });
    const advance = body.advanceExchange ?? rma.advanceExchange;
    const created = await prisma.rmaCase.create({
      data: {
        organizationId,
        unitId: unit.id,
        caseNumber: newCaseNumber(),
        reason: body.reason,
        symptom: body.symptom ?? null,
        status: 'OPEN',
        shipBy: rma.shipByHours ? new Date(Date.now() + rma.shipByHours * 3600000) : null,
        advanceExchange: advance,
        chargeable: rma.chargeable,
        fee: rma.fee,
        disposition: rma.disposition,
        notes: rma.note,
      },
    });
    await prisma.terminalUnit.update({ where: { id: unit.id }, data: { status: 'RMA' } });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'TERMINAL_RMA_OPENED',
      resourceType: 'RMA_CASE',
      resourceId: created.id,
      newValue: { caseNumber: created.caseNumber, reason: created.reason, chargeable: created.chargeable, fee: money(created.fee), covered, escalation: rma.escalation },
    });
    if (rma.escalation) {
      // Tamper is reported to the whole organization, not just whoever clicked.
      await emitEvent({ organizationId, event: 'terminal.tamper_suspected', data: { caseId: created.id, caseNumber: created.caseNumber, serial: unit.serial, evidence: rma.requiresEvidence } });
    }
    res.status(201).json({
      success: true,
      data: { ...created, fee: money(created.fee), policy: rma, warranty, requiresEvidence: rma.requiresEvidence, escalation: rma.escalation },
      message: rma.escalation ? `Quarantine required: ${rma.note}` : `Advance exchange: ${rma.note}`,
    });
  } catch (error) {
    handleError(error, res);
  }
});

const rmaAdvanceSchema = z.object({
  status: z.enum(['APPROVED', 'SHIPPED', 'RECEIVED', 'RESOLVED', 'DENIED', 'REPLACED']),
  replacementSerial: z.string().max(64).nullable().optional(),
  replacementUnitId: z.string().nullable().optional(),
  disposition: z.enum(['REPAIRED', 'REPLACED', 'REFUNDED', 'NO_FAULT_FOUND', 'TERMINATED']).nullable().optional(),
  note: z.string().max(400).nullable().optional(),
});

// POST /api/fleet/rma/:caseId/status — move the case and the asset together
router.post('/rma/:caseId/status', authMiddleware, requireRole('OWNER', 'ADMIN', 'MANAGER'), validateRequest(rmaAdvanceSchema), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.rmaCase.findFirst({ where: { id: String(req.params.caseId), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'RMA case not found' });
    const body = req.body as z.infer<typeof rmaAdvanceSchema>;
    const unit = await prisma.terminalUnit.findFirst({ where: { id: existing.unitId, organizationId } });
    const now = new Date();
    const updated = await prisma.rmaCase.update({
      where: { id: existing.id },
      data: {
        status: body.status,
        ...(body.status === 'SHIPPED' ? { shipBy: existing.shipBy ?? now } : {}),
        ...(body.status === 'RECEIVED' ? { receivedAt: now } : {}),
        ...(body.status === 'RESOLVED' || body.status === 'REPLACED' || body.status === 'DENIED' ? { resolvedAt: now } : {}),
        ...(body.replacementSerial !== undefined ? { replacementSerial: body.replacementSerial } : {}),
        ...(body.replacementUnitId !== undefined ? { replacementUnitId: body.replacementUnitId } : {}),
        ...(body.disposition !== undefined ? { disposition: body.disposition } : {}),
        ...(body.note !== undefined ? { notes: body.note } : {}),
      },
    });
    let replacement: { unitId: string; basis: string } | null = null;
    if (unit) {
      if (body.status === 'REPLACED' || body.status === 'RESOLVED') {
        await prisma.terminalUnit.update({ where: { id: unit.id }, data: { status: body.status === 'REPLACED' ? 'RETIRED' : 'IN_STOCK' } });
      } else if (body.status === 'DENIED') {
        // A denied claim means the fault unit comes back to the shelf, not the lane.
        await prisma.terminalUnit.update({ where: { id: unit.id }, data: { status: 'IN_STOCK' } });
      }
      if (body.status === 'REPLACED' && !updated.replacementUnitId) {
        const spares = await prisma.terminalUnit.findMany({ where: { organizationId, status: { in: ['IN_STOCK', 'ASSIGNED'] }, id: { not: unit.id } } });
        replacement = pickReplacement(spares.map(toUnitRow), { modelCode: unit.modelCode, locationId: unit.locationId });
        if (replacement) {
          await prisma.rmaCase.update({ where: { id: updated.id }, data: { replacementUnitId: replacement.unitId } });
          await prisma.terminalUnit.update({ where: { id: replacement.unitId }, data: { status: 'ASSIGNED', locationId: unit.locationId, registerId: unit.registerId } });
        }
      }
    }
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: `TERMINAL_RMA_${body.status}`,
      resourceType: 'RMA_CASE',
      resourceId: existing.id,
      previousValue: { status: existing.status, chargeable: existing.chargeable, fee: money(existing.fee) },
      newValue: { status: updated.status, disposition: updated.disposition, replacementUnitId: updated.replacementUnitId ?? replacement?.unitId ?? null },
    });
    const policy = fleetPolicy();
    res.json({
      success: true,
      data: { ...updated, fee: money(updated.fee), timeline: rmaTimeline(updated, { returnDays: policy.returnDays }), suggestedReplacement: replacement },
      warning: replacement ? null : body.status === 'REPLACED' ? 'No spare in stock: order a replacement and keep the lane on a reader that exists.' : undefined,
    });
  } catch (error) {
    handleError(error, res);
  }
});

// DELETE /api/fleet/:id — only a never-used unit can be removed
router.delete('/:id', authMiddleware, requireRole('OWNER', 'ADMIN'), async (req: AuthRequest, res: Response) => {
  try {
    const organizationId = req.user!.organizationId!;
    const existing = await prisma.terminalUnit.findFirst({ where: { id: String(req.params.id), organizationId } });
    if (!existing) return res.status(404).json({ success: false, message: 'Terminal not found' });
    if (existing.activatedAt || existing.status === 'ACTIVE') {
      throw new HttpError(422, 'An activated device cannot be deleted — retire it (POST /:id/status RETIRED) so the asset trail survives.');
    }
    await prisma.terminalUnit.delete({ where: { id: existing.id } });
    await createAuditEvent({
      organizationId,
      actorId: req.user!.employeeId,
      action: 'TERMINAL_DEREGISTERED',
      resourceType: 'TERMINAL_UNIT',
      resourceId: existing.id,
      previousValue: { serial: existing.serial, modelCode: existing.modelCode, status: existing.status },
    });
    res.json({ success: true, data: { deleted: existing.serial } });
  } catch (error) {
    handleError(error, res);
  }
});

export default router;
