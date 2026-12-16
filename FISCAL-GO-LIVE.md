# Fiscal Go-Live Runbook (per country)

**Audience:** the operator bringing a tenant live in a fiscalised market.
**Scope:** what the platform already does automatically, what you must obtain from a
government / accredited provider, and the exact config + endpoints to activate each
country's regime.

> ⚠️ This is operational guidance, **not legal advice**. Every regime below has its own
> accreditation, filing-format and audit obligations. Confirm specifics with a local
> tax advisor and the authority's certification list before going live.

---

## 1. How the fiscal engine already works (nothing to build)

Every completed sale is sealed into an append-only hash chain the moment it is captured:

- **Canonicalisation** → deterministic JSON of the receipt (auditors can re-derive the bytes).
- **Chaining** → each receipt embeds the seal of the one before it (deleting/editing a
  historical slip breaks every later document).
- **Sealing** → a keyed `SHA-256/HMAC` digest over `previous-seal | payload-hash | device`.
- **QR** → for the 13 QR regimes, a ZATCA/eTIMS-style TLV block is embedded automatically.
- **Transmission** → to a country bridge when configured, otherwise recorded as a
  *simulated acceptance* (the chain is still the legal record locally).

The rules for each country are routing metadata in
`packages/server/src/data/fiscalProfiles.ts` — the sealing engine reads them to decide
*how* to seal and *whether* to transmit. **38 regimes are modelled today.**

### Verified coverage (from `GET /api/fiscal/profiles`)
| Metric | Count |
|---|---|
| Regimes / countries | 38 / 38 |
| Signed receipt legally mandatory | 33 |
| QR on the receipt mandatory | 13 |
| Registered device / certificate required | 11 |
| Transmission split | 24 SYNC · 9 ASYNC · 2 PORTAL · 3 NONE |

---

## 2. Two secrets gate everything (set these once, host-wide)

| Env var | Why | When |
|---|---|---|
| `FISCAL_SEAL_SALT` | **Dedicated** HMAC key for the chain. If unset, seals fall back to `JWT_SECRET`, so a JWT rotation — or sealing the same DB from two environments with different JWTs — **invalidates the entire audit trail** (`/api/fiscal/chain/verify` → `ok=false`). | Set before the first sealed receipt. **Never rotate after receipts exist.** |
| `FISCAL_BRIDGE_URL` + `FISCAL_BRIDGE_TOKEN` | Bearer endpoint of your accredited fiscal/e-invoice provider (the "bridge"). | Set once you sign the provider contract for that country. Without it, transmission stays *simulated*. |

`FISCAL_RETRY_BASE_MS` / `FISCAL_RETRY_CAP_MS` tune the transmit backoff (default 1 m →
6 h cap, max 8 attempts). Optional.

Audit the current live-vs-simulated state anytime:

```bash
npm run live:readiness          # "Fiscal" section shows seal key LIVE + bridge SIMULATED/LIVE
```

---

## 3. Per-country activation

### A) Device / certificate regimes (11) — you must obtain hardware or a regulator cert
Register the device **per tenant** (not via env) at `POST /api/fiscal/devices`, then the
app embeds its serial into each seal.

| Code | Country | What to obtain from the authority / accredited vendor |
|---|---|---|
| `DE_TSE` | Germany | Certified **TSE** module (Technische Sicherheitseinrichtung); revision logs kept 10y |
| `FR_TSE` | France | **Certified anti-fraud system** attestation + storage/inalterability module |
| `SA_ZATCA` | Saudi Arabia | ZATCA Phase-2 **onboarding & CSID certificate**; TLV QR with cryptographic stamp |
| `KE_ETIMS` | Kenya | KRA **eTIMS Control Unit** serial + signing; buyer/invoice TLV QR |
| `TZ_EBM` | Tanzania | TRA **EBM (MISRA)** device approval |
| `BR_NFCE` | Brazil | **SAT / NFC-e** authorisation + IBGE QR |
| `MX_CFDI` | Mexico | **PAC** contract for CFDI 4.0 stamping (e-folio fiscal / SAT stamp) |
| `BE_GOLDEN` | Belgium | **Golden Share / VAT whitelist** certification; signed daily Z-report |
| `CL_TMV` | Chile | SII **timbre electrónico** authorisation |
| `PH_ORUS` | Philippines | **BIR-accredited CAS** (Cash Register System) + ORUS/LOI registration |
| `UG_EFD` | Uganda | URA **EFD / Tax Approval Device (TAD)** |

Registration payload:
```jsonc
// POST /api/fiscal/devices   (OWNER/ADMIN)
{ "profileCode": "SA_ZATCA", "serialNumber": "<device serial>",
  "activationCode": "<regulator activation secret>",   // stored encrypted at rest
  "publicKeyRef": "<cert thumbprint>", "locationId": "<optional>" }
```

### B) Bridge / e-invoice regimes — no device, but a provider contract + per-doc filing
Contract the accredited **PAC / e-invoicing provider**, set `FISCAL_BRIDGE_URL`/`_TOKEN`,
and sealed documents transmit automatically (SYNC inline, ASYNC queued). Covers the 24
SYNC + 9 ASYNC regimes **minus** the device ones above — e.g. `IT_SDI, PL_KSEF, ES_VERIFACTU,
NG_EINVOICE, IN_GST_IRP, MY_EINVOICE, TH_TDRI, RO_EFACTURA, PT_SAF_T, GR_MYDATA, HU_ONLINE,
AR_TF, EG_ETA, VN_EINV, KR_ETAX, TR_EARSIV, PK_FBR, BD_NBR, GH_EVAT, RW_ECMS, ID_PPN, MA_TVA`.

### C) Portal regimes (2) — periodic upload, no per-receipt API
`GB_SIMPLE` (Making Tax Digital) and `JP_QIS` (Qualified Invoice System): export the
MTD / qualified-invoice compatible records from Reports and upload to the authority portal.

### D) No national fiscalisation (3) — sealed locally anyway
`US_SIMPLE` (state sales-tax reporting), `AE_FTA` (certified POS, no per-receipt filing),
`CZ_EET` (EET abolished 2023). These still get an immutable hash chain — free audit proof.

---

## 4. Tenant onboarding sequence (once per merchant)

1. **Set the country** — the org's `countryCode` drives `fiscalProfileFor()`. A wrong code
   silently applies the `SIMPLE` fallback (seal-only, no filing).
2. **Set consumption tax** — `GET /api/fiscal/tax-profiles` returns the reference rate and
   `suggestedTaxRateFor(country)`; confirm the tenant's VAT/GST profile.
3. **Register the device** (section A regimes only) — `POST /api/fiscal/devices`, then set
   its status `ACTIVE` (`PUT /api/fiscal/devices/:id/status`).
4. **Confirm readiness** — `GET /api/fiscal/status`:
   - `profile` = expected regime, `sealRequired`, `deviceRequired`,
   - `deviceReady` = true (for device regimes), `bridgeConfigured` = true (for filing regimes).
5. **Verify a seal** — make a test sale or `POST /api/fiscal/seal`, then
   `GET /api/fiscal/chain/verify` → `ok: true, contiguous: true, sequenceGaps: []`.
6. **Flush the queue** — `POST /api/fiscal/transmit`; a real bridge returns an `externalRef`;
   with no bridge it reports `simulated: true` (expected until the contract is signed).

---

## 5. Ongoing compliance operations

| Task | Endpoint | Note |
|---|---|---|
| Inspect / re-verify the chain | `GET /api/fiscal/chain/verify` | Catches edits (invalid-seal) and deletions/reordering (broken-link) |
| One document audit (seal + QR decoded) | `GET /api/fiscal/documents/:id` | Returns `sealValid`, `linkValid`, decoded `qrFields`, `retentionUntil` |
| What may be purged, when | `GET /api/fiscal/retention` | Never purged while a legal hold is set |
| Data-residency / privacy guidance | `GET /api/fiscal/compliance` | Country `COMPLIANCE_PROFILES` (PDPA/GDPR-style + e-invoice format hints) |
| Full machine-readable matrix | `GET /api/fiscal/profiles` | The live source of truth for all 38 regimes |

Backfill: a missed seal is a compliance finding. `services/globalTasks.ts` runs a
fiscalisation **backfill** job that seals any completed order missing from the chain
(a tenant with no device for a device-mandatory regime is reported, not silently skipped).

Optional paid add-on: the **Fiscal Bridge** partner app (`appCatalog` code `FISCAL_BRIDGE`,
scope `fiscal:transmit`, usage-billed per transmission) wraps a signed transport to a
country regime with retry + proof-of-filing.

---

## 6. What is *not* in code (the business/legal actions you own)

- Regulator **device/certificates** and accreditation numbers (section A).
- **PAC / bridge provider contracts** and their credentials (`FISCAL_BRIDGE_*`).
- Filing-format sign-off per authority (XML/UBL variants, portal registration).
- **Data-residency** decisions — where the tenant's DB/objects physically live.

Once you hold any of these, drop the values into `.env.production` (bridge) and the app
(section 4) — `npm run live:readiness` will flip the `Fiscal` row from 🌐 SIMULATOR to 🟢 LIVE.
