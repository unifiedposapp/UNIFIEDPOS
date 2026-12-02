// Card-present reader models that Stripe Terminal can actually pair and drive.
//
// This list is intentionally Stripe-scoped. The pairing flow (§9 Terminal) sends
// the reader's registration code straight to Stripe's /terminal/readers, so a
// device Stripe does not support cannot be registered through this form even if
// the merchant physically owns one. The broader multi-vendor asset register
// (Clover, ID TECH, phone-as-terminal, and future non-Stripe terminals) lives in
// the Terminal Fleet catalogue (routes/fleet.ts + services/terminalFleet.ts),
// reachable from the app at /fleet.
//
// `code` is what gets stored on TerminalReader.deviceType (upper-cased server
// side). Keeping this in one place stops the pairing dropdown from drifting out
// of sync with the TerminalReaderType union in services/terminal.ts.

export interface TerminalReaderModel {
  code: string;        // stored value (upper-case slug)
  name: string;        // display label
  vendor: string;
  formFactor: string;
  note?: string;
}

// Ordered most-recommended first: current flagship, then the compact/PIN pad,
// the countertop, the handheld, and the legacy Bluetooth reader (being sunset).
export const STRIPE_PAIRABLE_READERS: TerminalReaderModel[] = [
  { code: 'STRIPE_S700', name: 'Stripe Reader S700', vendor: 'Stripe', formFactor: 'Countertop smart terminal', note: 'Current flagship — touchscreen, Ethernet/Wi-Fi.' },
  { code: 'WISEPAD_3', name: 'WisePad 3', vendor: 'BBPOS for Stripe', formFactor: 'Compact PIN pad', note: 'USB/Lightning/Bluetooth — contactless + PIN.' },
  { code: 'VERIFONE_P400', name: 'Verifone P400', vendor: 'Verifone', formFactor: 'Countertop terminal', note: 'Ethernet smart pinpad.' },
  { code: 'WISEPOS_E', name: 'WisePOS E', vendor: 'BBPOS for Stripe', formFactor: 'Wireless handheld', note: 'Android handheld terminal — Wi-Fi.' },
  { code: 'CHIPPER_2X', name: 'Stripe Reader M2', vendor: 'Stripe', formFactor: 'Mobile reader', note: 'Legacy Bluetooth reader (being sunset).' },
];

// Friendly display for a stored deviceType code, falling back to the raw value
// so any device recorded before this list existed still renders sensibly.
export function readerLabel(code: string): string {
  const key = String(code || '').toUpperCase();
  return STRIPE_PAIRABLE_READERS.find((r) => r.code === key)?.name || code || 'Unknown';
}

// Default pre-selected model for the pairing form (the current flagship).
export const DEFAULT_READER_CODE = STRIPE_PAIRABLE_READERS[0].code;
