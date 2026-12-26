import {
  MAX_AUTO_RETRIES,
  MAX_HOLD_WAIT_MS,
  bucketFor,
  governor,
  sleep,
} from './rateControl';
import { noteMaintenance } from '../services/maintenanceNotice';

// API root. Defaults to same-origin "/api" (single-container deploy where the
// Express server also serves this SPA). For split hosting (SPA on a CDN, API on
// another domain) set VITE_API_URL at build time to the full API root,
// e.g. "https://api.yourdomain.com/api".
const API_BASE = import.meta.env.VITE_API_URL || '/api';

function getToken(): string | null {
  return localStorage.getItem('pos_token');
}

// Read the JS-accessible CSRF cookie (double-submit pattern). The session cookie
// itself is httpOnly and intentionally never readable from JavaScript.
function getCsrfToken(): string | null {
  const m = document.cookie.match(/(?:^|;\s*)pos_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : null;
}

// A burst of parallel requests can all 401 at once when a token expires; this
// guard makes sure we clear the session and redirect to /login only once.
let redirectingToLogin = false;

/** Methods that can be replayed without changing anything server-side. */
const SAFE_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/** A partial filter map for a list endpoint; blank values are dropped. */
type Query = Record<string, string | number | boolean | null | undefined>;

/** Render a Query as `?a=b&c=d`, or '' when nothing survives the filter. */
function qs(params?: Query): string {
  const entries = Object.entries(params || {}).filter(([, v]) => v !== undefined && v !== null && v !== '');
  return entries.length ? '?' + new URLSearchParams(entries.map(([k, v]) => [k, String(v)])).toString() : '';
}

function buildHeaders(options: RequestInit): Record<string, string> {
  const token = getToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  // Attach the CSRF token on state-changing requests (required when the httpOnly
  // session cookie authenticates the call; harmless alongside a Bearer token).
  const method = (options.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
    const csrf = getCsrfToken();
    if (csrf) headers['X-CSRF-Token'] = csrf;
  }
  return headers;
}

/**
 * Read a JSON body defensively. Every endpoint answers JSON except the plain-text
 * blocklist export, and a SyntaxError from `response.json()` would otherwise
 * replace a meaningful 429/500 with "Unexpected token <".
 */
async function readBody(response: Response): Promise<any> {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { message: text.slice(0, 300) };
  }
}

/** Seconds the server asked us to wait, for the notice a UI can show. */
function retrySecondsOf(response: Response): number | undefined {
  const raw = response.headers.get('Retry-After');
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, Math.round(secs));
  const when = Date.parse(raw);
  return Number.isFinite(when) ? Math.max(0, Math.round((when - Date.now()) / 1000)) : undefined;
}

async function request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const replayable = SAFE_METHODS.includes(method);
  const key = bucketFor(endpoint);
  const retriesAllowed = replayable ? MAX_AUTO_RETRIES : 0;

  // Respect a cooldown the server already imposed on this address before
  // spending another request on it. Replays re-read the token each time, so a
  // session refreshed while we waited is used by the retry.
  let attempt = 0;
  for (;;) {
    attempt++;
    if (replayable) {
      const hold = governor.holdoffMs(key);
      if (hold > 0) await sleep(Math.min(hold, MAX_HOLD_WAIT_MS));
    }

    const response = await fetch(`${API_BASE}${endpoint}`, {
      ...options,
      headers: buildHeaders(options),
      credentials: 'include', // send the httpOnly session cookie (dual-mode auth)
    });

    const data = await readBody(response);

    // The platform off switch answers every tenant call with this code while an
    // operator has traffic stopped. Reported once here so a single banner can carry
    // the operator's message instead of every panel raising its own failure.
    if (response.status === 503 && data?.code === 'PLATFORM_MAINTENANCE') {
      noteMaintenance({ message: data.message, until: data.until });
    }

    // Feed the governor whatever the server said about rate limiting.
    const outcome = governor.observe({
      status: response.status,
      retryAfter: response.headers.get('Retry-After'),
      rateLimitReset: response.headers.get('RateLimit-Reset'),
      key,
    });

    if (response.ok) return data as T;

    // Throttled: replay a safe request after the delay the server asked for,
    // bounded by MAX_AUTO_RETRIES so a sustained outage still surfaces an error
    // rather than hanging the till forever.
    if (outcome.throttled && attempt <= retriesAllowed) {
      const wait = Math.max(outcome.waitMs, governor.holdoffMs(key));
      if (wait <= MAX_HOLD_WAIT_MS) {
        await sleep(wait);
        continue;
      }
    }

    // Session expiry / rejected token. The auth store marks the user as
    // authenticated purely from a token's presence in localStorage (it never
    // checks expiry), so an expired JWT would otherwise leave the whole app
    // silently returning 401 with no way back to the sign-in screen — which is
    // exactly why pages like Registers show empty data and a locked "Open
    // Register" action. Clear the stale session and bounce to /login, unless we
    // are already on a public auth page (so a failed sign-in surfaces its error
    // inline instead of causing a redirect loop).
    if (response.status === 401 && !redirectingToLogin) {
      const path = window.location.pathname;
      const onPublicAuthPage =
        path.startsWith('/login') ||
        path.startsWith('/register') ||
        path.startsWith('/reset-password') ||
        // A paired kiosk or pole display has no login by design: a 401 there means
        // "this device is not paired", not "the operator's session expired", and
        // must never wipe the till's session.
        path.startsWith('/device/');
      if (!onPublicAuthPage) {
        redirectingToLogin = true;
        localStorage.removeItem('pos_token');
        localStorage.removeItem('pos_user');
        localStorage.removeItem('pos_employee');
        localStorage.removeItem('pos_organization');
        window.location.assign('/login');
      }
    }
    throw statusError(response.status, data, retrySecondsOf(response));
  }
}

/**
 * Build the error thrown for a failed response. Beyond the human message we keep
 * the HTTP `status` and the server's machine-readable `code` (e.g.
 * 'REGISTER_LOCKED', 'PIN_INVALID') attached, so a caller can react to a locked
 * drawer or a wrong PIN without parsing prose.
 */
function statusError(
  status: number,
  data: any,
  retryAfterSeconds?: number,
): Error & { status?: number; code?: string; data?: any; body?: any; retryAfterSeconds?: number } {
  const error = new Error(data?.error || data?.message || 'Request failed') as Error & {
    status?: number;
    code?: string;
    data?: any;
    body?: any;
    retryAfterSeconds?: number;
  };
  error.status = status;
  error.code = data?.code;
  error.data = data?.data;
  // The whole response body, because some failures carry their detail beside
  // `data` (e.g. AGE_VERIFICATION_REQUIRED ships `minAge` and `items` at the top
  // level so the till can open the right prompt without a second round trip).
  error.body = data;
  // 429/503 answers carry how long to wait; a caller can show "retry in Ns"
  // instead of an opaque "too many requests".
  if (typeof retryAfterSeconds === 'number') error.retryAfterSeconds = retryAfterSeconds;
  return error;
}

export const api = {
  /**
   * Authenticated file download (payroll CSV, report CSV).
   *
   * These endpoints answer with bytes, not JSON, and they still require the
   * Bearer token — so a plain <a href> would arrive unauthenticated. Fetch the
   * blob and let the caller save it.
   */
  downloadFile: async (
    endpoint: string,
    options: { method?: string; body?: any } = {},
  ): Promise<Blob> => {
    const token = getToken();
    const method = (options.method || 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    if (options.body !== undefined) headers['Content-Type'] = 'application/json';
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
      const csrf = getCsrfToken();
      if (csrf) headers['X-CSRF-Token'] = csrf;
    }

    const response = await fetch(`${API_BASE}${endpoint}`, {
      method,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      headers,
      credentials: 'include',
    });
    if (!response.ok) {
      let data: any = {};
      try {
        data = await response.json();
      } catch {
        // A failed CSV download is not guaranteed to be JSON; the status is
        // still enough to describe the failure.
        data = { message: `Download failed (${response.status})` };
      }
      throw statusError(response.status, data);
    }
    return response.blob();
  },

  // Auth
  login: (email: string, password: string) =>
    request<any>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }),
  getMe: () => request<any>('/auth/me'),
  logout: () => request<any>('/auth/logout', { method: 'POST' }),
  register: (data: {
    name: string; email: string; password: string; organizationName: string;
    country: string; countryCode: string; currency?: string; industry?: string; phone?: string;
  }) => request<any>('/auth/register', { method: 'POST', body: JSON.stringify(data) }),
  forgotPassword: (email: string) =>
    request<any>('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),
  resetPassword: (token: string, password: string) =>
    request<any>('/auth/reset-password', { method: 'POST', body: JSON.stringify({ token, password }) }),
  // MFA / TOTP two-factor (§37)
  getMfaStatus: () => request<any>('/auth/mfa/status'),
  mfaSetup: () => request<any>('/auth/mfa/setup', { method: 'POST' }),
  mfaEnable: (code: string) =>
    request<any>('/auth/mfa/enable', { method: 'POST', body: JSON.stringify({ code }) }),
  mfaDisable: (code: string) =>
    request<any>('/auth/mfa/disable', { method: 'POST', body: JSON.stringify({ code }) }),
  mfaVerify: (mfaToken: string, code: string) =>
    request<any>('/auth/mfa/verify', { method: 'POST', body: JSON.stringify({ mfaToken, code }) }),
  getUsers: () => request<any>('/auth/users'),
  createUser: (data: { email: string; password: string; name: string; role: string }) =>
    request<any>('/auth/users', { method: 'POST', body: JSON.stringify(data) }),

  // Inventory / Products
  getProducts: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/inventory/products${query}`);
  },
  getProduct: (id: string) => request<any>(`/inventory/products/${id}`),
  createProduct: (data: any) =>
    request<any>('/inventory/products', { method: 'POST', body: JSON.stringify(data) }),
  updateProduct: (id: string, data: any) =>
    request<any>(`/inventory/products/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteProduct: (id: string) =>
    request<any>(`/inventory/products/${id}`, { method: 'DELETE' }),
  getCategories: () => request<any>('/inventory/categories'),
  createCategory: (data: any) =>
    request<any>('/inventory/categories', { method: 'POST', body: JSON.stringify(data) }),
  updateCategory: (id: string, data: any) =>
    request<any>(`/inventory/categories/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteCategory: (id: string) =>
    request<any>(`/inventory/categories/${id}`, { method: 'DELETE' }),
  getLowStock: () => request<any>('/inventory/low-stock'),

  // Orders
  getOrders: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/orders${query}`);
  },
  getOrder: (id: string) => request<any>(`/orders/${id}`),
  createOrder: (data: any) =>
    request<any>('/orders', { method: 'POST', body: JSON.stringify(data) }),
  refundOrder: (id: string, data?: any) =>
    request<any>(`/orders/${id}/refund`, { method: 'POST', body: JSON.stringify(data || {}) }),
  cancelOrder: (id: string) =>
    request<any>(`/orders/${id}/cancel`, { method: 'POST' }),
  holdOrder: (id: string) =>
    request<any>(`/orders/${id}/hold`, { method: 'PUT' }),
  recallOrder: (id: string) =>
    request<any>(`/orders/${id}/recall`, { method: 'PUT' }),
  getHeldOrders: () => request<any>('/orders/held'),
  updateOrderStatus: (id: string, status: string) =>
    request<any>(`/orders/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) }),

  // Receipts
  getReceipt: (orderId: string) => request<any>(`/receipts/${orderId}`),

  // Audit
  getAuditEvents: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/audit${query}`);
  },

  // Customers
  getCustomers: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/customers${query}`);
  },
  getCustomer: (id: string) => request<any>(`/customers/${id}`),
  createCustomer: (data: any) =>
    request<any>('/customers', { method: 'POST', body: JSON.stringify(data) }),
  updateCustomer: (id: string, data: any) =>
    request<any>(`/customers/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteCustomer: (id: string) =>
    request<any>(`/customers/${id}`, { method: 'DELETE' }),

  // Registers
  getRegisters: () => request<any>('/registers'),
  createRegister: (data: any) =>
    request<any>('/registers', { method: 'POST', body: JSON.stringify(data) }),
  getRegisterSession: () => request<any>('/registers/session'),
  openRegister: (data: { registerId: string; openingCash: number }) =>
    request<any>('/registers/open', { method: 'POST', body: JSON.stringify(data) }),
  closeRegister: (data: { closingCash: number; notes?: string }) =>
    request<any>('/registers/close', { method: 'POST', body: JSON.stringify(data) }),
  // ── Individual cashier PIN + drawer handover lock (§37 / §7) ──
  getRegisterPolicy: () => request<any>('/registers/policy'),
  updateRegisterPolicy: (idleLockMinutes: number) =>
    request<any>('/registers/policy', { method: 'PUT', body: JSON.stringify({ idleLockMinutes }) }),
  getRegisterPinStatus: () => request<any>('/registers/pin'),
  setRegisterPin: (pin: string, currentPin?: string) =>
    request<any>('/registers/pin', { method: 'POST', body: JSON.stringify({ pin, currentPin }) }),
  resetRegisterPin: (employeeId: string) =>
    request<any>('/registers/pin/reset', { method: 'POST', body: JSON.stringify({ employeeId }) }),
  lockRegister: (reason: 'MANUAL' | 'IDLE' = 'MANUAL') =>
    request<any>('/registers/lock', { method: 'POST', body: JSON.stringify({ reason }) }),
  unlockRegister: (pin: string) =>
    request<any>('/registers/unlock', { method: 'POST', body: JSON.stringify({ pin }) }),
  getActiveRegisterSessions: () => request<any>('/registers/sessions/active'),
  forceUnlockRegisterSession: (sessionId: string) =>
    request<any>(`/registers/sessions/${sessionId}/unlock`, { method: 'POST' }),
  forceCloseRegisterSession: (sessionId: string, data?: { closingCash?: number; notes?: string }) =>
    request<any>(`/registers/sessions/${sessionId}/close`, { method: 'POST', body: JSON.stringify(data || {}) }),

  // Locations
  getLocations: () => request<any>('/locations'),
  createLocation: (data: any) =>
    request<any>('/locations', { method: 'POST', body: JSON.stringify(data) }),
  updateLocation: (id: string, data: any) =>
    request<any>(`/locations/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteLocation: (id: string) =>
    request<any>(`/locations/${id}`, { method: 'DELETE' }),

  // Reports
  getTodayReport: () => request<any>('/reports/today'),
  getSalesReport: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/reports/sales${query}`);
  },
  getDailyReport: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/reports/daily${query}`);
  },
  getDrilldown: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/reports/drilldown${query}`);
  },
  getLaborReport: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/reports/labor${query}`);
  },
  getInventoryReport: () => request<any>('/reports/inventory'),

  // Settings
  getSettings: () => request<any>('/settings'),
  // Full ISO 4217 catalog served by the backend (source of truth for currencies).
  getCurrencies: () => request<any>('/settings/currencies'),
  updateSettings: (data: any) =>
    request<any>('/settings', { method: 'PUT', body: JSON.stringify(data) }),
  uploadSettingsMedia: (data: { name: string; dataUrl: string }) =>
    request<any>('/settings/media', { method: 'POST', body: JSON.stringify(data) }),
  deleteSettingsMedia: (mediaId: string) =>
    request<any>(`/settings/media/${mediaId}`, { method: 'DELETE' }),

  // Compliance center (privacy / GDPR / CCPA / PCI-DSS)
  getComplianceChecklist: () => request<any>('/compliance/checklist'),
  getComplianceConsent: () => request<any>('/compliance/consent'),
  saveComplianceConsent: (data: any) =>
    request<any>('/compliance/consent', { method: 'POST', body: JSON.stringify(data) }),
  getComplianceRequests: () => request<any>('/compliance/requests'),
  exportComplianceData: () => request<any>('/compliance/export', { method: 'POST' }),
  requestComplianceDeletion: (reason?: string) =>
    request<any>('/compliance/deletion-request', { method: 'POST', body: JSON.stringify({ reason }) }),
  // Data governance (§37): retention, purge, breach register, RoPA
  getRetention: () => request<any>('/compliance/retention'),
  updateRetention: (data: { dataRetentionDays?: number | null; legalHold?: boolean }) =>
    request<any>('/compliance/retention', { method: 'PUT', body: JSON.stringify(data) }),
  purgeRetainedData: () => request<any>('/compliance/purge', { method: 'POST' }),
  getBreaches: () => request<any>('/compliance/breaches'),
  createBreach: (data: { title: string; description?: string; severity?: string; affectedRecords?: number }) =>
    request<any>('/compliance/breaches', { method: 'POST', body: JSON.stringify(data) }),
  updateBreach: (id: string, data: any) =>
    request<any>(`/compliance/breaches/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  notifyBreach: (id: string, data: { regulator?: boolean; individuals?: boolean; note?: string }) =>
    request<any>(`/compliance/breaches/${id}/notify`, { method: 'POST', body: JSON.stringify(data) }),
  getRopa: () => request<any>('/compliance/ropa'),

  // Webhooks
  getWebhooks: () => request<any>('/webhooks'),
  createWebhook: (data: any) =>
    request<any>('/webhooks', { method: 'POST', body: JSON.stringify(data) }),
  updateWebhook: (id: string, data: any) =>
    request<any>(`/webhooks/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteWebhook: (id: string) =>
    request<any>(`/webhooks/${id}`, { method: 'DELETE' }),
  getWebhookEvents: () => request<any>('/webhooks/events'),

  // Loyalty
  getLoyaltyPrograms: () => request<any>('/loyalty/programs'),
  createLoyaltyProgram: (data: any) =>
    request<any>('/loyalty/programs', { method: 'POST', body: JSON.stringify(data) }),
  updateLoyaltyProgram: (id: string, data: any) =>
    request<any>(`/loyalty/programs/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  getLoyaltyTransactions: (customerId: string) =>
    request<any>(`/loyalty/customers/${customerId}/transactions`),
  earnLoyaltyPoints: (data: { customerId: string; points: number; reason?: string }) =>
    request<any>('/loyalty/earn', { method: 'POST', body: JSON.stringify(data) }),
  redeemLoyaltyPoints: (data: { customerId: string; points: number; reason?: string }) =>
    request<any>('/loyalty/redeem', { method: 'POST', body: JSON.stringify(data) }),

  // Restaurant
  getRestaurantTables: () => request<any>('/restaurant/tables'),
  createRestaurantTable: (data: any) =>
    request<any>('/restaurant/tables', { method: 'POST', body: JSON.stringify(data) }),
  updateTableStatus: (id: string, status: string) =>
    request<any>(`/restaurant/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) }),
  updateRestaurantTable: (id: string, data: Record<string, unknown>) =>
    request<any>(`/restaurant/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteRestaurantTable: (id: string) =>
    request<any>(`/restaurant/${id}`, { method: 'DELETE' }),
  getRestaurantOverview: () => request<any>('/restaurant/overview'),
  getReservations: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/restaurant/reservations${query}`);
  },
  createReservation: (data: any) =>
    request<any>('/restaurant/reservations', { method: 'POST', body: JSON.stringify(data) }),
  updateReservationStatus: (id: string, status: string) =>
    request<any>(`/restaurant/reservations/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) }),
  deleteReservation: (id: string) =>
    request<any>(`/restaurant/reservations/${id}`, { method: 'DELETE' }),
  getWaitlist: () => request<any>('/restaurant/waitlist'),
  addToWaitlist: (data: any) =>
    request<any>('/restaurant/waitlist', { method: 'POST', body: JSON.stringify(data) }),
  updateWaitlistStatus: (id: string, status: string) =>
    request<any>(`/restaurant/waitlist/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) }),

  // Accounting
  getAccountingEntries: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/accounting/entries${query}`);
  },
  createAccountingEntry: (data: any) =>
    request<any>('/accounting/entries', { method: 'POST', body: JSON.stringify(data) }),
  reconcileEntry: (id: string) =>
    request<any>(`/accounting/entries/${id}/reconcile`, { method: 'PUT' }),
  getAccountingSummary: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/accounting/summary${query}`);
  },

  // Employees
  getEmployees: () => request<any>('/employees'),
  getEmployee: (id: string) => request<any>(`/employees/${id}`),
  updateEmployee: (id: string, data: any) =>
    request<any>(`/employees/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  clockEmployee: (id: string, action: string) =>
    request<any>(`/employees/${id}/time`, { method: 'POST', body: JSON.stringify({ action }) }),
  getEmployeeTimeEntries: (id: string) =>
    request<any>(`/employees/${id}/time-entries`),

  // Suppliers
  getSuppliers: () => request<any>('/suppliers'),
  createSupplier: (data: any) =>
    request<any>('/suppliers', { method: 'POST', body: JSON.stringify(data) }),
  updateSupplier: (id: string, data: any) =>
    request<any>(`/suppliers/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteSupplier: (id: string) =>
    request<any>(`/suppliers/${id}`, { method: 'DELETE' }),

  // Purchasing
  getPurchaseOrders: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/purchasing/orders${query}`);
  },
  createPurchaseOrder: (data: any) =>
    request<any>('/purchasing/orders', { method: 'POST', body: JSON.stringify(data) }),
  deletePurchaseOrder: (id: string) =>
    request<any>(`/purchasing/orders/${id}`, { method: 'DELETE' }),
  receivePurchaseOrder: (id: string, items: any[]) =>
    request<any>(`/purchasing/orders/${id}/receive`, { method: 'POST', body: JSON.stringify({ items }) }),

  // AI Insights
  getAIInsights: () => request<any>('/ai/insights'),
  // Actionable suggestions (reorder/staffing/win-back) + one-click apply.
  getAISuggestions: () => request<any>('/ai/suggestions'),
  applyAIReorder: (payload?: { supplierId?: string; items?: { productId: string; quantity: number; unitCost?: number }[]; notes?: string }) =>
    request<any>('/ai/reorder/apply', { method: 'POST', body: JSON.stringify(payload || {}) }),

  // Payments
  // Active PSP config (publishable key / simulator flag) for checkout.
  getPaymentConfig: () => request<any>('/payments/config'),
  // Full global payment-methods catalog (optionally filtered by ?country=&channel=).
  getPaymentMethods: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/payments/methods${query}`);
  },
  getPayments: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/payments${query}`);
  },
  processPayment: (data: any) =>
    request<any>('/payments/process', { method: 'POST', body: JSON.stringify(data) }),
  voidPayment: (id: string) =>
    request<any>(`/payments/${id}/void`, { method: 'POST' }),
  refundPayment: (data: any) =>
    request<any>('/payments/refund', { method: 'POST', body: JSON.stringify(data) }),
  settlePayment: (id: string) =>
    request<any>(`/payments/${id}/settle`, { method: 'PUT' }),
  reconcilePayment: (id: string) =>
    request<any>(`/payments/${id}/reconcile`, { method: 'PUT' }),
  getRefunds: () => request<any>('/payments/refunds'),

  // Inventory Operations
  getTransfers: () => request<any>('/inventory-ops/transfers'),
  createTransfer: (data: any) =>
    request<any>('/inventory-ops/transfers', { method: 'POST', body: JSON.stringify(data) }),
  receiveTransfer: (id: string, items: any[]) =>
    request<any>(`/inventory-ops/transfers/${id}/receive`, { method: 'POST', body: JSON.stringify({ items }) }),
  getStockCounts: () => request<any>('/inventory-ops/counts'),
  createStockCount: (data: any) =>
    request<any>('/inventory-ops/counts', { method: 'POST', body: JSON.stringify(data) }),
  adjustStock: (data: any) =>
    request<any>('/inventory-ops/adjust', { method: 'POST', body: JSON.stringify(data) }),
  getInventoryMovements: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/inventory-ops/movements${query}`);
  },

  // Marketing
  getMarketingOverview: () => request<any>('/marketing/overview'),
  getPromotions: () => request<any>('/marketing/promotions'),
  createPromotion: (data: any) =>
    request<any>('/marketing/promotions', { method: 'POST', body: JSON.stringify(data) }),
  updatePromotion: (id: string, data: any) =>
    request<any>(`/marketing/promotions/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deletePromotion: (id: string) =>
    request<any>(`/marketing/promotions/${id}`, { method: 'DELETE' }),
  getCoupons: () => request<any>('/marketing/coupons'),
  createCoupon: (data: any) =>
    request<any>('/marketing/coupons', { method: 'POST', body: JSON.stringify(data) }),
  updateCoupon: (id: string, data: any) =>
    request<any>(`/marketing/coupons/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteCoupon: (id: string) =>
    request<any>(`/marketing/coupons/${id}`, { method: 'DELETE' }),
  redeemCoupon: (id: string) =>
    request<any>(`/marketing/coupons/${id}/redeem`, { method: 'POST' }),
  validateCoupon: (code: string, orderTotal?: number) =>
    request<any>('/marketing/coupons/validate', { method: 'POST', body: JSON.stringify({ code, orderTotal }) }),
  getCampaigns: () => request<any>('/marketing/campaigns'),
  createCampaign: (data: any) =>
    request<any>('/marketing/campaigns', { method: 'POST', body: JSON.stringify(data) }),
  updateCampaign: (id: string, data: any) =>
    request<any>(`/marketing/campaigns/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  launchCampaign: (id: string, segmentKey?: string) =>
    request<any>(`/marketing/campaigns/${id}/launch`, { method: 'POST', body: JSON.stringify({ segmentKey }) }),
  engageCampaign: (id: string, type: 'open' | 'convert') =>
    request<any>(`/marketing/campaigns/${id}/engage`, { method: 'POST', body: JSON.stringify({ type }) }),
  cancelCampaign: (id: string) =>
    request<any>(`/marketing/campaigns/${id}/cancel`, { method: 'POST' }),
  getSegments: () => request<any>('/marketing/segments'),

  // AI Copilot
  askCopilot: (question: string) =>
    request<any>('/copilot/ask', { method: 'POST', body: JSON.stringify({ question }) }),
  getForecast: () => request<any>('/copilot/forecast'),

  // Enterprise
  getRegions: () => request<any>('/enterprise/regions'),
  createRegion: (data: any) =>
    request<any>('/enterprise/regions', { method: 'POST', body: JSON.stringify(data) }),
  getWarehouses: () => request<any>('/enterprise/warehouses'),
  createWarehouse: (data: any) =>
    request<any>('/enterprise/warehouses', { method: 'POST', body: JSON.stringify(data) }),
  getEnterpriseOverview: () => request<any>('/enterprise/overview'),
  // Global region coverage — provision one region per UN geoscheme sub-region
  provisionGlobalRegions: () =>
    request<any>('/enterprise/regions/provision-global', { method: 'POST' }),
  getRegionCoverage: () => request<any>('/enterprise/regions/coverage'),

  // ── Retail Engine (§18) ──────────────────────────────────────
  // Gift Cards
  getGiftCards: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/retail/gift-cards${query}`);
  },
  createGiftCard: (data: any) =>
    request<any>('/retail/gift-cards', { method: 'POST', body: JSON.stringify(data) }),
  getGiftCard: (id: string) => request<any>(`/retail/gift-cards/${id}`),
  addGiftCardFunds: (id: string, amount: number) =>
    request<any>(`/retail/gift-cards/${id}/add-funds`, { method: 'POST', body: JSON.stringify({ amount }) }),
  activateGiftCard: (id: string) =>
    request<any>(`/retail/gift-cards/${id}/activate`, { method: 'POST' }),
  lookupGiftCard: (cardNumber: string) =>
    request<any>(`/retail/gift-cards/lookup?cardNumber=${encodeURIComponent(cardNumber)}`),
  redeemGiftCard: (id: string, amount: number) =>
    request<any>(`/retail/gift-cards/${id}/redeem`, { method: 'POST', body: JSON.stringify({ amount }) }),

  // Store Credit
  getStoreCredits: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/retail/store-credits${query}`);
  },
  issueStoreCredit: (data: any) =>
    request<any>('/retail/store-credits', { method: 'POST', body: JSON.stringify(data) }),
  redeemStoreCredit: (id: string, amount: number) =>
    request<any>(`/retail/store-credits/${id}/redeem`, { method: 'POST', body: JSON.stringify({ amount }) }),

  // Layaway
  getLayaways: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/retail/layaways${query}`);
  },
  createLayaway: (data: any) =>
    request<any>('/retail/layaways', { method: 'POST', body: JSON.stringify(data) }),
  payLayaway: (id: string, amount: number) =>
    request<any>(`/retail/layaways/${id}/pay`, { method: 'PUT', body: JSON.stringify({ amount }) }),
  cancelLayaway: (id: string, cancellationFee?: number) =>
    request<any>(`/retail/layaways/${id}/cancel`, { method: 'PUT', body: JSON.stringify({ cancellationFee }) }),

  // Exchanges
  processExchange: (data: any) =>
    request<any>('/retail/exchanges', { method: 'POST', body: JSON.stringify(data) }),

  // Suspended Carts
  getSuspendedCarts: () => request<any>('/retail/suspended-carts'),
  saveSuspendedCart: (data: any) =>
    request<any>('/retail/suspended-carts', { method: 'POST', body: JSON.stringify(data) }),
  resumeSuspendedCart: (id: string) =>
    request<any>(`/retail/suspended-carts/${id}/resume`, { method: 'POST' }),
  deleteSuspendedCart: (id: string) =>
    request<any>(`/retail/suspended-carts/${id}`, { method: 'DELETE' }),

  // ── Permissions / RBAC (§15) ─────────────────────────────────
  getRoles: () => request<any>('/permissions/roles'),
  createRole: (data: any) =>
    request<any>('/permissions/roles', { method: 'POST', body: JSON.stringify(data) }),
  updateRole: (id: string, data: any) =>
    request<any>(`/permissions/roles/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteRole: (id: string) =>
    request<any>(`/permissions/roles/${id}`, { method: 'DELETE' }),
  assignRolePermissions: (id: string, permissionIds: string[]) =>
    request<any>(`/permissions/roles/${id}/permissions`, { method: 'PUT', body: JSON.stringify({ permissionIds }) }),
  getPermissions: () => request<any>('/permissions'),
  seedPermissions: () =>
    request<any>('/permissions/seed', { method: 'POST' }),
  assignEmployeeRole: (employeeId: string, roleId: string) =>
    request<any>(`/permissions/employees/${employeeId}/role`, { method: 'PUT', body: JSON.stringify({ roleId }) }),
  checkPermission: (resource: string, action: string) =>
    request<any>(`/permissions/check?resource=${resource}&action=${action}`),

  // ── Device Management (§38) ──────────────────────────────────
  getDevices: () => request<any>('/devices'),
  registerDevice: (data: any) =>
    request<any>('/devices', { method: 'POST', body: JSON.stringify(data) }),
  getDevice: (id: string) => request<any>(`/devices/${id}`),
  assignDevice: (id: string, data: any) =>
    request<any>(`/devices/${id}/assign`, { method: 'PUT', body: JSON.stringify(data) }),
  updateDeviceStatus: (id: string, status: string) =>
    request<any>(`/devices/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) }),
  deviceHeartbeat: (id: string) =>
    request<any>(`/devices/${id}/heartbeat`, { method: 'POST' }),
  getDeviceSyncConfig: (id: string) => request<any>(`/devices/${id}/sync-config`),
  revokeDeviceCredential: (id: string) =>
    request<any>(`/devices/${id}/revoke`, { method: 'POST' }),
  getDeviceOverview: () => request<any>('/devices/overview'),

  // ── Enhanced Accounting (§31) ────────────────────────────────
  // Reconciliation
  generateDailyReconciliation: (date: string) =>
    request<any>('/accounting/reconcile/daily', { method: 'POST', body: JSON.stringify({ date }) }),
  confirmReconciliation: (id: string, actualBalance: number, notes?: string) =>
    request<any>(`/accounting/reconcile/${id}/confirm`, { method: 'PUT', body: JSON.stringify({ actualBalance, notes }) }),
  getReconciliationHistory: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/accounting/reconcile/history${query}`);
  },
  voidEntry: (id: string) =>
    request<any>(`/accounting/entries/${id}/void`, { method: 'POST' }),

  // Tax Report
  getTaxReport: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/accounting/tax-report${query}`);
  },

  // COGS & Profit Margins
  getCogsReport: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/accounting/cogs${query}`);
  },

  // Expenses
  getExpenses: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/accounting/expenses${query}`);
  },
  createExpense: (data: any) =>
    request<any>('/accounting/expenses', { method: 'POST', body: JSON.stringify(data) }),
  approveExpense: (id: string) =>
    request<any>(`/accounting/expenses/${id}/approve`, { method: 'PUT' }),

  // Invoices
  getInvoices: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/accounting/invoices${query}`);
  },
  createInvoice: (data: any) =>
    request<any>('/accounting/invoices', { method: 'POST', body: JSON.stringify(data) }),
  updateInvoiceStatus: (id: string, status: string) =>
    request<any>(`/accounting/invoices/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) }),

  // Profit & Loss
  getPnL: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/accounting/pnl${query}`);
  },

  // ── System / Observability (§39) ─────────────────────────────
  getSystemMetrics: () => request<any>('/system/metrics'),
  getObservability: () => request<any>('/system/observability'),
  getBackupConfig: () => request<any>('/system/backup-config'),
  getNFR: () => request<any>('/system/nfr'),

  // ── Commerce Hub (§13 Omnichannel / §48 Phase 3) ─────────────
  getCommerceOverview: () => request<any>('/commerce/overview'),

  // Sales channels
  getSalesChannels: () => request<any>('/commerce/channels'),
  createSalesChannel: (data: any) =>
    request<any>('/commerce/channels', { method: 'POST', body: JSON.stringify(data) }),
  updateSalesChannel: (id: string, data: any) =>
    request<any>(`/commerce/channels/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteSalesChannel: (id: string) =>
    request<any>(`/commerce/channels/${id}`, { method: 'DELETE' }),
  getChannelStats: (id: string) => request<any>(`/commerce/channels/${id}/stats`),

  // Online / omnichannel orders
  getCommerceOrders: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/commerce/orders${query}`);
  },
  createOnlineOrder: (data: any) =>
    request<any>('/commerce/orders', { method: 'POST', body: JSON.stringify(data) }),
  getCommerceOrder: (id: string) => request<any>(`/commerce/orders/${id}`),
  cancelCommerceOrder: (id: string) =>
    request<any>(`/commerce/orders/${id}/cancel`, { method: 'POST' }),

  // Fulfillment queue
  getFulfillmentQueue: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/commerce/fulfillment${query}`);
  },
  updateFulfillment: (id: string, data: any) =>
    request<any>(`/commerce/fulfillment/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  setFulfillmentStatus: (id: string, status: string) =>
    request<any>(`/commerce/fulfillment/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),

  // Pickup & curbside
  getPickupOrders: () => request<any>('/commerce/pickup'),
  markPickupReady: (id: string) =>
    request<any>(`/commerce/pickup/${id}/ready`, { method: 'POST' }),
  markPickupComplete: (id: string) =>
    request<any>(`/commerce/pickup/${id}/complete`, { method: 'POST' }),

  // Delivery
  getDeliveryZones: () => request<any>('/commerce/delivery/zones'),
  createDeliveryZone: (data: any) =>
    request<any>('/commerce/delivery/zones', { method: 'POST', body: JSON.stringify(data) }),
  updateDeliveryZone: (id: string, data: any) =>
    request<any>(`/commerce/delivery/zones/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteDeliveryZone: (id: string) =>
    request<any>(`/commerce/delivery/zones/${id}`, { method: 'DELETE' }),
  quoteDelivery: (data: any) =>
    request<any>('/commerce/delivery/quote', { method: 'POST', body: JSON.stringify(data) }),
  getDeliveries: () => request<any>('/commerce/deliveries'),
  dispatchDelivery: (id: string, data?: any) =>
    request<any>(`/commerce/deliveries/${id}/dispatch`, { method: 'POST', body: JSON.stringify(data || {}) }),
  markDelivered: (id: string) =>
    request<any>(`/commerce/deliveries/${id}/delivered`, { method: 'POST' }),

  // Marketplace / commerce integrations
  getCommerceIntegrations: () => request<any>('/commerce/integrations'),
  connectIntegration: (data: any) =>
    request<any>('/commerce/integrations', { method: 'POST', body: JSON.stringify(data) }),
  updateIntegration: (id: string, data: any) =>
    request<any>(`/commerce/integrations/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  disconnectIntegration: (id: string) =>
    request<any>(`/commerce/integrations/${id}`, { method: 'DELETE' }),
  syncIntegration: (id: string) =>
    request<any>(`/commerce/integrations/${id}/sync`, { method: 'POST' }),

  // Omnichannel inventory
  getOmnichannelInventory: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/commerce/inventory/omnichannel${query}`);
  },
  sourceFulfillment: (data: { productId: string; quantity?: number }) =>
    request<any>('/commerce/fulfillment/source', { method: 'POST', body: JSON.stringify(data) }),

  // ── Enterprise (multi-region / warehouses) ─────────────────
  updateRegion: (id: string, data: any) =>
    request<any>(`/enterprise/regions/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteRegion: (id: string) =>
    request<any>(`/enterprise/regions/${id}`, { method: 'DELETE' }),
  updateWarehouse: (id: string, data: any) =>
    request<any>(`/enterprise/warehouses/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteWarehouse: (id: string) =>
    request<any>(`/enterprise/warehouses/${id}`, { method: 'DELETE' }),
  assignLocationRegion: (locationId: string, regionId: string | null) =>
    request<any>(`/enterprise/locations/${locationId}/assign-region`, { method: 'PUT', body: JSON.stringify({ regionId }) }),

  // ── System health (§39) ────────────────────────────────────
  getSystemHealth: () => request<any>('/system/health'),

  // ── Developer Platform (§30 / §40 Phase 5) ─────────────────
  getApiKeys: () => request<any>('/developer/keys'),
  generateApiKey: (name: string) =>
    request<any>('/developer/keys/generate', { method: 'POST', body: JSON.stringify({ name }) }),
  registerOAuthApp: (data: { name: string; redirectUri: string; scopes?: string[] }) =>
    request<any>('/developer/oauth/register', { method: 'POST', body: JSON.stringify(data) }),
  getDeveloperIntegrations: () => request<any>('/developer/integrations'),
  connectDeveloperIntegration: (data: any) =>
    request<any>('/developer/integrations', { method: 'POST', body: JSON.stringify(data) }),
  disconnectDeveloperIntegration: (id: string) =>
    request<any>(`/developer/integrations/${id}/disconnect`, { method: 'PUT' }),
  getSandboxStatus: () => request<any>('/developer/sandbox/status'),
  resetSandbox: () => request<any>('/developer/sandbox/reset', { method: 'POST' }),
  testWebhook: (webhookId: string, event?: string) =>
    request<any>('/developer/test/webhook', { method: 'POST', body: JSON.stringify({ webhookId, event }) }),
  getMarketplace: () => request<any>('/developer/marketplace'),
  getDeveloperCatalog: () => request<any>('/developer/catalog'),
  getApiDocs: () => request<any>('/developer/docs'),

  // ── Product Catalog (§11) ──────────────────────────────────
  getCatalogOverview: () => request<any>('/catalog/overview'),
  // Brands
  getBrands: () => request<any>('/catalog/brands'),
  createBrand: (data: any) =>
    request<any>('/catalog/brands', { method: 'POST', body: JSON.stringify(data) }),
  updateBrand: (id: string, data: any) =>
    request<any>(`/catalog/brands/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteBrand: (id: string) => request<any>(`/catalog/brands/${id}`, { method: 'DELETE' }),
  // Tax rules
  getTaxRules: () => request<any>('/catalog/tax-rules'),
  createTaxRule: (data: any) =>
    request<any>('/catalog/tax-rules', { method: 'POST', body: JSON.stringify(data) }),
  updateTaxRule: (id: string, data: any) =>
    request<any>(`/catalog/tax-rules/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteTaxRule: (id: string) => request<any>(`/catalog/tax-rules/${id}`, { method: 'DELETE' }),
  // Variants
  getVariants: (productId: string) => request<any>(`/catalog/products/${productId}/variants`),
  createVariant: (data: any) =>
    request<any>('/catalog/variants', { method: 'POST', body: JSON.stringify(data) }),
  deleteVariant: (id: string) => request<any>(`/catalog/variants/${id}`, { method: 'DELETE' }),
  // Modifier groups & modifiers
  getModifierGroups: () => request<any>('/catalog/modifier-groups'),
  createModifierGroup: (data: any) =>
    request<any>('/catalog/modifier-groups', { method: 'POST', body: JSON.stringify(data) }),
  deleteModifierGroup: (id: string) => request<any>(`/catalog/modifier-groups/${id}`, { method: 'DELETE' }),
  getModifiers: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/catalog/modifiers${query}`);
  },
  createModifier: (data: any) =>
    request<any>('/catalog/modifiers', { method: 'POST', body: JSON.stringify(data) }),
  deleteModifier: (id: string) => request<any>(`/catalog/modifiers/${id}`, { method: 'DELETE' }),
  // Price lists
  getPriceLists: () => request<any>('/catalog/price-lists'),
  getPriceList: (id: string) => request<any>(`/catalog/price-lists/${id}`),
  createPriceList: (data: any) =>
    request<any>('/catalog/price-lists', { method: 'POST', body: JSON.stringify(data) }),
  setPriceListItem: (id: string, data: { productId: string; price: number }) =>
    request<any>(`/catalog/price-lists/${id}/items`, { method: 'POST', body: JSON.stringify(data) }),
  deletePriceList: (id: string) => request<any>(`/catalog/price-lists/${id}`, { method: 'DELETE' }),
  // Bundles
  getBundles: () => request<any>('/catalog/bundles'),
  createBundle: (data: any) =>
    request<any>('/catalog/bundles', { method: 'POST', body: JSON.stringify(data) }),
  deleteBundle: (id: string) => request<any>(`/catalog/bundles/${id}`, { method: 'DELETE' }),
  // Kits
  getKits: () => request<any>('/catalog/kits'),
  createKit: (data: any) =>
    request<any>('/catalog/kits', { method: 'POST', body: JSON.stringify(data) }),
  deleteKit: (id: string) => request<any>(`/catalog/kits/${id}`, { method: 'DELETE' }),
  // Composite products
  getComposites: () => request<any>('/catalog/composites'),
  createComposite: (data: any) =>
    request<any>('/catalog/composites', { method: 'POST', body: JSON.stringify(data) }),
  addCompositeOption: (id: string, data: any) =>
    request<any>(`/catalog/composites/${id}/options`, { method: 'POST', body: JSON.stringify(data) }),
  addCompositeOptionValue: (optionId: string, data: any) =>
    request<any>(`/catalog/options/${optionId}/values`, { method: 'POST', body: JSON.stringify(data) }),
  deleteComposite: (id: string) => request<any>(`/catalog/composites/${id}`, { method: 'DELETE' }),

  // ── Offline-first Sync Engine (§25 / §26) ──────────────────
  pushSyncTransactions: (transactions: any[]) =>
    request<any>('/sync/transactions', { method: 'POST', body: JSON.stringify({ transactions }) }),
  getSyncTransactions: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/sync/transactions${query}`);
  },
  getSyncStatus: () => request<any>('/sync/status'),
  getSyncConflicts: () => request<any>('/sync/conflicts'),
  resolveSyncConflict: (id: string) =>
    request<any>(`/sync/conflicts/${id}/resolve`, { method: 'POST' }),

  // ── Notifications (§5) ─────────────────────────────────────
  getNotifications: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/notifications${query}`);
  },
  getUnreadCount: () => request<any>('/notifications/unread-count'),
  getNotificationPreferences: () => request<any>('/notifications/preferences'),
  updateNotificationPreferences: (data: any) =>
    request<any>('/notifications/preferences', { method: 'PUT', body: JSON.stringify(data) }),
  createNotification: (data: any) =>
    request<any>('/notifications', { method: 'POST', body: JSON.stringify(data) }),
  markNotificationRead: (id: string) =>
    request<any>(`/notifications/${id}/read`, { method: 'POST' }),
  markAllNotificationsRead: () =>
    request<any>('/notifications/read-all', { method: 'POST' }),
  deleteNotification: (id: string) =>
    request<any>(`/notifications/${id}`, { method: 'DELETE' }),

  // ── Inventory Batches / Lots / Serials (§12) ───────────────
  getBatches: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/inventory-ops/batches${query}`);
  },
  createBatch: (data: any) =>
    request<any>('/inventory-ops/batches', { method: 'POST', body: JSON.stringify(data) }),
  consumeBatch: (id: string, data: { quantity: number; notes?: string }) =>
    request<any>(`/inventory-ops/batches/${id}/consume`, { method: 'POST', body: JSON.stringify(data) }),
  setBatchStatus: (id: string, status: string) =>
    request<any>(`/inventory-ops/batches/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
  getSerials: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/inventory-ops/serials${query}`);
  },
  createSerials: (data: any) =>
    request<any>('/inventory-ops/serials', { method: 'POST', body: JSON.stringify(data) }),
  setSerialStatus: (id: string, data: { status: string; soldOrderItemId?: string }) =>
    request<any>(`/inventory-ops/serials/${id}/status`, { method: 'PUT', body: JSON.stringify(data) }),

  // ── Chargebacks / Disputes / Payouts / Settlements (§10) ───
  getChargebacks: () => request<any>('/payments/chargebacks'),
  createChargeback: (data: { paymentId: string; amount: number; reason?: string }) =>
    request<any>('/payments/chargebacks', { method: 'POST', body: JSON.stringify(data) }),
  resolveChargeback: (id: string, status: string) =>
    request<any>(`/payments/chargebacks/${id}/resolve`, { method: 'PUT', body: JSON.stringify({ status }) }),
  getDisputes: () => request<any>('/payments/disputes'),
  createDispute: (data: { paymentId: string; amount: number; reason?: string }) =>
    request<any>('/payments/disputes', { method: 'POST', body: JSON.stringify(data) }),
  resolveDispute: (id: string, status: string) =>
    request<any>(`/payments/disputes/${id}/resolve`, { method: 'PUT', body: JSON.stringify({ status }) }),
  getPayouts: () => request<any>('/payments/payouts'),
  createPayout: (data: { amount: number; currency?: string; paymentId?: string; scheduledAt?: string }) =>
    request<any>('/payments/payouts', { method: 'POST', body: JSON.stringify(data) }),
  setPayoutStatus: (id: string, status: string) =>
    request<any>(`/payments/payouts/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) }),
  getSettlements: () => request<any>('/payments/settlements'),

  // ── Payment Links (§9) ─────────────────────────────────────
  getPaymentLinks: () => request<any>('/payment-links'),
  createPaymentLink: (data: { amount: number; currency?: string; description?: string; customerId?: string; orderId?: string; maxPayments?: number; expiresAt?: string }) =>
    request<any>('/payment-links', { method: 'POST', body: JSON.stringify(data) }),
  getPaymentLink: (id: string) => request<any>(`/payment-links/${id}`),
  cancelPaymentLink: (id: string) =>
    request<any>(`/payment-links/${id}/cancel`, { method: 'PUT' }),
  deletePaymentLink: (id: string) =>
    request<any>(`/payment-links/${id}`, { method: 'DELETE' }),
  // Public (unauthenticated) checkout — used by the /pay/:token page.
  getPublicPaymentLink: (token: string) => request<any>(`/payment-links/public/${token}`),
  payPublicPaymentLink: (token: string, data: { paymentMethodId?: string; method?: string }) =>
    request<any>(`/payment-links/public/${token}/pay`, { method: 'POST', body: JSON.stringify(data) }),

  // ── Receipt delivery (§ checkout): email / text / public digital e-receipt ──
  emailReceipt: (orderId: string, to?: string) =>
    request<any>(`/receipts/${orderId}/email`, { method: 'POST', body: JSON.stringify({ to }) }),
  textReceipt: (orderId: string, to?: string) =>
    request<any>(`/receipts/${orderId}/sms`, { method: 'POST', body: JSON.stringify({ to }) }),
  createReceiptShare: (orderId: string) =>
    request<any>(`/receipts/${orderId}/share`, { method: 'POST' }),
  // Public (unauthenticated) digital e-receipt — used by the /r/:token page.
  getPublicReceipt: (token: string) => request<any>(`/receipts/public/${token}`),

  // ── Fraud Detection (§37) ──────────────────────────────────
  getFraudAlerts: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/fraud${query}`);
  },
  getFraudStats: () => request<any>('/fraud/stats'),
  getFraudAlert: (id: string) => request<any>(`/fraud/${id}`),
  updateFraudAlertStatus: (id: string, status: string, note?: string) =>
    request<any>(`/fraud/${id}/status`, { method: 'PUT', body: JSON.stringify({ status, note }) }),

  // ── Restaurant extensions (§17): QR ordering, catering, food-cost ──
  getTableQrToken: (tableId: string) => request<any>(`/restaurant/tables/${tableId}/qr-token`),
  createTableQrToken: (tableId: string) =>
    request<any>(`/restaurant/tables/${tableId}/qr-token`, { method: 'POST' }),
  revokeTableQrToken: (tableId: string) =>
    request<any>(`/restaurant/tables/${tableId}/qr-token`, { method: 'DELETE' }),
  getCateringOrders: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/restaurant/catering${query}`);
  },
  createCateringOrder: (data: any) =>
    request<any>('/restaurant/catering', { method: 'POST', body: JSON.stringify(data) }),
  getCateringOrder: (id: string) => request<any>(`/restaurant/catering/${id}`),
  updateCateringStatus: (id: string, status: string) =>
    request<any>(`/restaurant/catering/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) }),
  getFoodCostAnalysis: (target?: number) =>
    request<any>(`/restaurant/menu/food-cost${target ? `?target=${target}` : ''}`),

  // Public guest QR ordering (no auth) — used by the /order/:token guest page.
  getPublicQrTable: (token: string) => request<any>(`/public/qr/${token}`),
  submitPublicQrOrder: (token: string, data: { items: { productId: string; quantity: number; notes?: string }[]; customerName?: string; phone?: string }) =>
    request<any>(`/public/qr/${token}/order`, { method: 'POST', body: JSON.stringify(data) }),
  getPublicQrOrder: (token: string, orderId: string) =>
    request<any>(`/public/qr/${token}/order/${orderId}`),

  // ── Web Push (VAPID) ───────────────────────────────────────
  getPushConfig: () => request<any>('/push/config'),
  subscribePush: (data: { endpoint: string; keys: { p256dh: string; auth: string }; userAgent?: string }) =>
    request<any>('/push/subscribe', { method: 'POST', body: JSON.stringify(data) }),
  unsubscribePush: (endpoint: string) =>
    request<any>('/push/subscribe', { method: 'DELETE', body: JSON.stringify({ endpoint }) }),
  getPushSubscriptions: () => request<any>('/push/subscriptions'),
  sendTestPush: (data?: { title?: string; body?: string }) =>
    request<any>('/push/test', { method: 'POST', body: JSON.stringify(data || {}) }),
  generateVapidKeys: () => request<any>('/push/vapid-keys'),

  // ── Real-time (SSE) status ─────────────────────────────────
  getRealtimeStatus: () => request<any>('/realtime/status'),

  // ── AI analytics depth (forecast / anomalies / RFM) ────────
  getAIForecast: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/ai/forecast${query}`);
  },
  getAIAnomalies: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/ai/anomalies${query}`);
  },
  getAISegments: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/ai/segments${query}`);
  },
  getCopilotSummary: (metrics?: any) =>
    request<any>('/ai/copilot-summary', { method: 'POST', body: JSON.stringify({ metrics }) }),

  // ── Media asset library (S3/DB) ────────────────────────────
  getMediaBackend: () => request<any>('/media/backend'),
  getMedia: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/media${query}`);
  },
  uploadMedia: (data: { name?: string; mimeType: string; dataUrl: string; folder?: string; width?: number; height?: number }) =>
    request<any>('/media', { method: 'POST', body: JSON.stringify(data) }),
  getMediaAsset: (id: string) => request<any>(`/media/${id}`),
  deleteMediaAsset: (id: string) => request<any>(`/media/${id}`, { method: 'DELETE' }),

  // ── Fiscalization: country regimes, hash-chain seals, verification ──
  getFiscalProfiles: () => request<any>('/fiscal/profiles'),
  getTaxProfiles: () => request<any>('/fiscal/tax-profiles'),
  getFiscalStatus: () => request<any>('/fiscal/status'),
  getFiscalDevices: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/fiscal/devices${query}`);
  },
  createFiscalDevice: (data: any) => request<any>('/fiscal/devices', { method: 'POST', body: JSON.stringify(data) }),
  updateFiscalDeviceStatus: (id: string, status: string) =>
    request<any>(`/fiscal/devices/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) }),
  retireFiscalDevice: (id: string) => request<any>(`/fiscal/devices/${id}`, { method: 'DELETE' }),
  sealFiscalDocument: (data: { orderId: string; receiptNumber?: string; locationId?: string }) =>
    request<any>('/fiscal/seal', { method: 'POST', body: JSON.stringify(data) }),
  getFiscalDocuments: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/fiscal/documents${query}`);
  },
  getFiscalDocument: (id: string) => request<any>(`/fiscal/documents/${id}`),
  verifyFiscalChain: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/fiscal/chain/verify${query}`);
  },
  transmitFiscalDocuments: (data?: { limit?: number }) =>
    request<any>('/fiscal/transmit', { method: 'POST', body: JSON.stringify(data || {}) }),
  getFiscalRetention: () => request<any>('/fiscal/retention'),
  
    // ── Country compliance / data-protection profiles ──
    getComplianceProfiles: () => request<any>('/fiscal/compliance'),
  
    // ── Regional payment gateways (Paystack / Flutterwave / M-Pesa) ──
    getRegionalGateways: () => request<any>('/regional/gateways'),
    connectRegionalGateway: (data: any) => request<any>('/regional/connect', { method: 'PUT', body: JSON.stringify(data) }),
    disconnectRegionalGateway: (id: string) => request<any>(`/regional/connect/${id}`, { method: 'DELETE' }),
    regionalCharge: (data: { provider: string; orderId?: string; amount?: number; currency?: string; email?: string; phoneNumber?: string; reference?: string; description?: string }) =>
      request<any>('/regional/charge', { method: 'POST', body: JSON.stringify(data) }),
    verifyRegionalTransaction: (provider: string, reference: string) =>
      request<any>(`/regional/verify/${encodeURIComponent(provider)}/${encodeURIComponent(reference)}`),

  // ── Local payment rails + settlement reconciliation ──
  getRailCatalog: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/rails/catalog${query}`);
  },
  getRailsForMarket: (countryCode: string) => request<any>(`/rails/market/${countryCode}`),
  validateRailIdentifier: (data: { kind: string; identifier: string; keyType?: string | null }) =>
    request<any>('/rails/validate', { method: 'POST', body: JSON.stringify(data) }),
  quoteRail: (data: { amount: number; countryCode?: string; currency?: string; feePercent?: number; feeFixed?: number }) =>
    request<any>('/rails/quote', { method: 'POST', body: JSON.stringify(data) }),
  getRailAccounts: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/rails/accounts${query}`);
  },
  createRailAccount: (data: any) => request<any>('/rails/accounts', { method: 'POST', body: JSON.stringify(data) }),
  setPrimaryRailAccount: (id: string) => request<any>(`/rails/accounts/${id}/primary`, { method: 'PUT' }),
  removeRailAccount: (id: string) => request<any>(`/rails/accounts/${id}`, { method: 'DELETE' }),
  createSettlementBatch: (data: {
    railCode: string;
    lines: { reference?: string | null; externalReference?: string | null; providerRef?: string | null; amount: number; fee?: number; valueDate?: string | null }[];
    provider?: string;
    batchDate?: string;
    currency?: string;
    tolerance?: number;
    feeTolerance?: number;
    autoMatchFrom?: string;
    autoMatchTo?: string;
  }) => request<any>('/rails/settlements', { method: 'POST', body: JSON.stringify(data) }),
  getSettlementBatches: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/rails/settlements${query}`);
  },
  getSettlementBatch: (id: string) => request<any>(`/rails/settlements/${id}`),
  signOffSettlement: (id: string, data?: { note?: string }) =>
    request<any>(`/rails/settlements/${id}/sign-off`, { method: 'POST', body: JSON.stringify(data || {}) }),

  // ── Agentic back-office: replenishment drafts awaiting a human approval ──
  runReplenishment: (data?: any) => request<any>('/agent/replenish', { method: 'POST', body: JSON.stringify(data || {}) }),
  getReplenishmentRuns: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/agent/runs${query}`);
  },
  getReplenishmentRun: (id: string) => request<any>(`/agent/runs/${id}`),
  approveReplenishmentRun: (id: string) => request<any>(`/agent/runs/${id}/approve`, { method: 'POST' }),
  discardReplenishmentRun: (id: string, reason?: string) =>
    request<any>(`/agent/runs/${id}/discard`, { method: 'POST', body: JSON.stringify({ reason }) }),
  getAgentLowStock: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/agent/low-stock${query}`);
  },
  getAgentForecast: (productId: string, params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/agent/forecast/${productId}${query}`);
  },
  getAgentOverview: () => request<any>('/agent/overview'),

  // ── Vertical solutions marketplace ──
  getVerticals: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/verticals${query}`);
  },
  getVerticalCapabilities: () => request<any>('/verticals/capabilities'),
  getPosHints: () => request<any>('/verticals/pos/hints'),
  getVerticalMarketFit: () => request<any>('/verticals/market/fit'),
  getVertical: (code: string) => request<any>(`/verticals/${code}`),
  installVertical: (code: string, data?: { confirmations?: string[]; config?: Record<string, unknown> }) =>
    request<any>(`/verticals/${code}/install`, { method: 'POST', body: JSON.stringify(data || {}) }),
  retireVertical: (code: string) => request<any>(`/verticals/${code}/retire`, { method: 'POST', body: JSON.stringify({}) }),
  configureVertical: (code: string, config: Record<string, unknown>) =>
    request<any>(`/verticals/${code}/config`, { method: 'PUT', body: JSON.stringify(config) }),

  // ── Embedded finance: underwriting, facilities, daily sweeps ──
  getFinanceEligibility: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/finance/eligibility${query}`);
  },
  applyForFacility: (data: { requestedAmount: number; termMonths?: number; acknowledgeTerms?: boolean }) =>
    request<any>('/finance/apply', { method: 'POST', body: JSON.stringify(data) }),
  getCreditFacilities: () => request<any>('/finance/facilities'),
  getCreditFacility: (id: string) => request<any>(`/finance/facilities/${id}`),
  approveCreditFacility: (id: string, data?: any) =>
    request<any>(`/finance/facilities/${id}/approve`, { method: 'POST', body: JSON.stringify(data || {}) }),
  declineCreditFacility: (id: string, reason?: string) =>
    request<any>(`/finance/facilities/${id}/decline`, { method: 'POST', body: JSON.stringify({ reason }) }),
  sweepCreditFacility: (id: string) => request<any>(`/finance/facilities/${id}/sweep`, { method: 'POST' }),
  getFinancePosition: () => request<any>('/finance/position'),
  quoteFacility: (data: { principal: number; annualRatePercent?: number; months?: number }) =>
    request<any>('/finance/quote', { method: 'POST', body: JSON.stringify(data) }),

  // ── Agentic commerce: signed mandates + the public machine surface ──
  createAgentMandate: (data: any) => request<any>('/agents/mandates', { method: 'POST', body: JSON.stringify(data) }),
  getAgentMandates: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/agents/mandates${query}`);
  },
  revokeAgentMandate: (id: string, reason?: string) =>
    request<any>(`/agents/mandates/${id}/revoke`, { method: 'POST', body: JSON.stringify({ reason }) }),
  getAgentStorefrontOverview: () => request<any>('/agents/overview'),
  // Public, unauthenticated: the /agents page previews what an agent sees.
  getPublicAgentDescriptor: (merchant: string) => request<any>(`/agents/public/descriptor?merchant=${encodeURIComponent(merchant)}`),
  getPublicAgentCatalog: (merchant: string, params?: Record<string, string>) => {
    const query = new URLSearchParams({ merchant, ...(params || {}) }).toString();
    return request<any>(`/agents/public/catalog.jsonld?${query}`);
  },
  verifyAgentMandate: (data: { merchantId: string; mandate: any }) =>
    request<any>('/agents/public/mandate/verify', { method: 'POST', body: JSON.stringify(data) }),
  checkoutAgentMandate: (data: { merchantId: string; mandate: any; signature: string }) =>
    request<any>('/agents/public/mandate/checkout', { method: 'POST', body: JSON.stringify(data) }),

  // ── Store mesh: leader election, fencing tokens, conflict merge ──
  getMeshStatus: () => request<any>('/mesh/status'),
  getMeshLocation: (locationId: string) => request<any>(`/mesh/locations/${locationId}`),
  claimMeshLeadership: (locationId: string, data: { deviceId: string; epoch?: number | null; leaseSeconds?: number; reason?: string }) =>
    request<any>(`/mesh/locations/${locationId}/claim`, { method: 'POST', body: JSON.stringify(data) }),
  sendMeshHeartbeat: (locationId: string, deviceId: string) =>
    request<any>(`/mesh/locations/${locationId}/heartbeat`, { method: 'POST', body: JSON.stringify({ deviceId }) }),
  commitMeshWrite: (locationId: string, data: { deviceId: string; epoch: number; sequence: number }) =>
    request<any>(`/mesh/locations/${locationId}/commit`, { method: 'POST', body: JSON.stringify(data) }),
  resolveMeshConflict: (data: { base: number; writes: { deviceId: string; deviceTimestamp: string; delta?: number | null; value?: number | null; epoch?: number | null }[] }) =>
    request<any>('/mesh/conflicts/resolve', { method: 'POST', body: JSON.stringify(data) }),
  getMeshReconciliation: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/mesh/reconcile${query}`);
  },

  // ── Franchise: agreements, royalties, transfer pricing, consolidation ──
  getFranchiseAgreements: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/franchise/agreements${query}`);
  },
  saveFranchiseAgreement: (data: any) => request<any>('/franchise/agreements', { method: 'POST', body: JSON.stringify(data) }),
  setFranchiseAgreementStatus: (id: string, status: string, reason?: string) =>
    request<any>(`/franchise/agreements/${id}/status`, { method: 'POST', body: JSON.stringify({ status, reason }) }),
  previewRoyalty: (data: { agreement: any; period: any }) =>
    request<any>('/franchise/royalties/preview', { method: 'POST', body: JSON.stringify(data) }),
  accrueRoyalties: (data?: { periodStart?: string; periodEnd?: string }) =>
    request<any>('/franchise/royalties/accrue', { method: 'POST', body: JSON.stringify(data || {}) }),
  getRoyaltyAccruals: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/franchise/royalties${query}`);
  },
  setRoyaltyAccrualStatus: (id: string, status: string, note?: string) =>
    request<any>(`/franchise/royalties/${id}/status`, { method: 'POST', body: JSON.stringify({ status, note }) }),
  quoteTransferPrice: (data: { cost: number; markupPercent?: number; freight?: number; quantity?: number; fromAgreement?: string }) =>
    request<any>('/franchise/transfer-price', { method: 'POST', body: JSON.stringify(data) }),
  getConsolidatedPnl: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/franchise/consolidated${query}`);
  },

  // ── Ecosystem: partner apps, scopes, custom fields ──
  getAppCatalog: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/apps/catalog${query}`);
  },
  getAppManifest: (code: string) => request<any>(`/apps/catalog/${code}`),
  installApp: (data: { appCode: string; scopes?: string[]; config?: any; acknowledgeScopes?: boolean }) =>
    request<any>('/apps/install', { method: 'POST', body: JSON.stringify(data) }),
  uninstallApp: (code: string) => request<any>(`/apps/${code}/uninstall`, { method: 'POST', body: JSON.stringify({}) }),
  rotateAppToken: (code: string) => request<any>(`/apps/${code}/token`, { method: 'POST' }),
  updateAppScopes: (code: string, scopes: string[]) =>
    request<any>(`/apps/${code}/scopes`, { method: 'PUT', body: JSON.stringify({ scopes }) }),
  getAppInstallations: () => request<any>('/apps/installs'),
  verifyAppToken: (data: { token: string; appCode?: string; requiredScopes?: string[] }) =>
    request<any>('/apps/verify-token', { method: 'POST', body: JSON.stringify(data) }),
  getCustomFields: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/apps/fields${query}`);
  },
  saveCustomField: (data: any) => request<any>('/apps/fields', { method: 'POST', body: JSON.stringify(data) }),
  deactivateCustomField: (id: string) => request<any>(`/apps/fields/${id}`, { method: 'DELETE' }),
  getCustomFieldValues: (entityUuid: string, entity?: string) =>
    request<any>(`/apps/fields/values/${entityUuid}${entity ? `?entity=${entity}` : ''}`),
  saveCustomFieldValues: (data: { entityUuid: string; entity?: string; values: Record<string, unknown>; partial?: boolean }) =>
    request<any>('/apps/fields/values', { method: 'POST', body: JSON.stringify(data) }),
  getEcosystemOverview: () => request<any>('/apps/overview'),

  // ── paid add-ons: entitlements, checkout, usage, config ──
  getAppEntitlements: () => request<any>('/apps/entitlements'),
  subscribeApp: (code: string, data?: { interval?: 'MONTH' | 'YEAR'; startTrial?: boolean }) =>
    request<any>(`/apps/${code}/subscribe`, { method: 'POST', body: JSON.stringify(data || {}) }),
  cancelApp: (code: string) => request<any>(`/apps/${code}/cancel`, { method: 'POST', body: JSON.stringify({}) }),
  reactivateApp: (code: string) => request<any>(`/apps/${code}/reactivate`, { method: 'POST', body: JSON.stringify({}) }),
  purchaseApp: (code: string, data: { months: number; amount: number; currency?: string; reference?: string }) =>
    request<any>(`/apps/${code}/purchase`, { method: 'POST', body: JSON.stringify(data) }),
  recordAppUsage: (code: string, data: { unit?: string; quantity?: number; dedupKey?: string; metadata?: any }) =>
    request<any>(`/apps/${code}/usage`, { method: 'POST', body: JSON.stringify(data) }),
  getAppUsage: (code: string, days?: number) => request<any>(`/apps/${code}/usage${days ? `?days=${days}` : ''}`),
  setAppConfig: (code: string, config: Record<string, unknown>) =>
    request<any>(`/apps/${code}/config`, { method: 'POST', body: JSON.stringify({ config }) }),
  getAppConfig: (code: string) => request<any>(`/apps/${code}/config`),

  // ── Peer benchmarking (k-anonymous, noised) ──
  getBenchmarkMetrics: () => request<any>('/benchmark/metrics'),
  getBenchmark: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/benchmark${query}`);
  },
  getAllBenchmarks: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/benchmark/all${query}`);
  },
  getBenchmarkProfile: () => request<any>('/benchmark/profile'),
  getBenchmarkSnapshots: () => request<any>('/benchmark/snapshots'),
  getBenchmarkCohort: (metric: string, params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/benchmark/cohort/${metric}${query}`);
  },

  // ── FX / exchange-rate layer (multi-currency consolidation) ──
  getFxRates: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/fx/rates${query}`);
  },
  getFxProvider: () => request<any>('/fx/provider'),
  fxConvert: (data: { amount: number; from: string; to: string; at?: string; maxAgeDays?: number; live?: boolean }) =>
    request<any>('/fx/convert', { method: 'POST', body: JSON.stringify(data) }),
  importFxRates: (data: { rates: { from: string; to: string; rate: number; effectiveDate?: string; source?: string }[]; source?: string; fetchLive?: boolean }) =>
    request<any>('/fx/import', { method: 'POST', body: JSON.stringify(data) }),

  // ── Recurring subscription billing ──
  getSubscriptionPlans: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/subscriptions/plans${query}`);
  },
  createSubscriptionPlan: (data: any) =>
    request<any>('/subscriptions/plans', { method: 'POST', body: JSON.stringify(data) }),
  updateSubscriptionPlan: (id: string, data: any) =>
    request<any>(`/subscriptions/plans/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteSubscriptionPlan: (id: string) =>
    request<any>(`/subscriptions/plans/${id}`, { method: 'DELETE' }),
  getSubscriptions: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/subscriptions${query}`);
  },
  createSubscription: (data: any) =>
    request<any>('/subscriptions', { method: 'POST', body: JSON.stringify(data) }),
  getSubscription: (id: string) => request<any>(`/subscriptions/${id}`),
  getSubscriptionInvoices: (id: string) => request<any>(`/subscriptions/${id}/invoices`),
  cancelSubscription: (id: string, data?: { atPeriodEnd?: boolean; reason?: string }) =>
    request<any>(`/subscriptions/${id}/cancel`, { method: 'POST', body: JSON.stringify(data || {}) }),
  reinstateSubscription: (id: string) =>
    request<any>(`/subscriptions/${id}/reinstate`, { method: 'POST' }),
  generateSubscriptionInvoices: () =>
    request<any>('/subscriptions/generate-invoices', { method: 'POST' }),
  getSubscriptionOverview: () => request<any>('/subscriptions/overview'),

  // ── Enterprise SSO (OIDC/SAML) + SCIM ──
  getSsoConnections: () => request<any>('/sso/connections'),
  saveSsoConnection: (data: { providerType: string; label?: string; clientId?: string; clientSecret?: string; issuer?: string; metadataUrl?: string; domainWhitelist?: string[]; enabled?: boolean }) =>
    request<any>('/sso/connections', { method: 'POST', body: JSON.stringify(data) }),
  deleteSsoConnection: (id: string) =>
    request<any>(`/sso/connections/${id}`, { method: 'DELETE' }),
  discoverSso: (email: string) => request<any>(`/sso/discover?email=${encodeURIComponent(email)}`),
  /** Full browser-navigation URL that starts an SSO login for a connection. */
  ssoAuthorizeUrl: (connectionId: string) => `${API_BASE}/sso/authorize?connectionId=${encodeURIComponent(connectionId)}`,

  // ── Online storefront: merchant setup + the public shop (no auth) ──
  getStorefronts: () => request<any>('/storefront'),
  createStorefront: (data: any) => request<any>('/storefront', { method: 'POST', body: JSON.stringify(data) }),
  updateStorefront: (id: string, data: any) =>
    request<any>(`/storefront/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteStorefront: (id: string) => request<any>(`/storefront/${id}`, { method: 'DELETE' }),
  getStorefrontOrders: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/storefront/orders${query}`);
  },
  setStorefrontOrderStatus: (id: string, status: string, note?: string) =>
    request<any>(`/storefront/orders/${id}/status`, { method: 'POST', body: JSON.stringify({ status, note }) }),
  getStorefrontOverview: () => request<any>('/storefront/overview'),
  // Public, unauthenticated shop surface.
  getPublicStorefront: (slug: string) => request<any>(`/storefront/public/${encodeURIComponent(slug)}`),
  placeStorefrontOrder: (slug: string, data: any) =>
    request<any>(`/storefront/public/${encodeURIComponent(slug)}/order`, { method: 'POST', body: JSON.stringify(data) }),
  getStorefrontOrderStatus: (slug: string, token: string) =>
    request<any>(`/storefront/public/${encodeURIComponent(slug)}/order/${encodeURIComponent(token)}`),

  // ── Barcode labels ──
  buildLabels: (data: { productIds?: string[]; includeAll?: boolean; categoryId?: string; missingBarcodesOnly?: boolean; copies?: number; persistBarcodes?: boolean }) =>
    request<any>('/products/labels', { method: 'POST', body: JSON.stringify(data) }),
  scanProduct: (code: string) => request<any>(`/products/scan/${encodeURIComponent(code)}`),

  // ── Automatic inventory-availability sync ──
  // Recompute which products are listed for sale from live stock across the board.
  reconcileInventory: () => request<any>('/inventory/reconcile', { method: 'POST' }),

  // ── Trading-pattern reports ──
  getPeakHoursReport: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/reports/peak-hours${query}`);
  },
  getDeadStockReport: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/reports/dead-stock${query}`);
  },

  // ── Purchasing: real purchase orders with a send/receive lifecycle ──
  getPurchaseOrderSummary: () => request<any>('/purchasing/summary'),
  updatePurchaseOrder: (id: string, data: any) =>
    request<any>(`/purchasing/orders/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  sendPurchaseOrder: (id: string) => request<any>(`/purchasing/orders/${id}/send`, { method: 'POST' }),
  cancelPurchaseOrder: (id: string) => request<any>(`/purchasing/orders/${id}/cancel`, { method: 'POST' }),
  getSupplierOrders: (supplierId: string) => request<any>(`/purchasing/suppliers/${supplierId}/orders`),

  // ── Delivery channels ──
  getDeliveryChannels: () => request<any>('/delivery/channels'),
  getDeliveryConnections: () => request<any>('/delivery/connections'),
  connectDeliveryChannel: (data: any) => request<any>('/delivery/connect', { method: 'POST', body: JSON.stringify(data) }),
  disconnectDeliveryChannel: (id: string) => request<any>(`/delivery/connect/${id}`, { method: 'DELETE' }),
  pingDeliveryChannel: (id: string) => request<any>(`/delivery/connect/${id}/ping`, { method: 'POST' }),
  getDeliveryQueue: () => request<any>('/delivery/queue'),
  dispatchToChannel: (orderId: string, data?: { provider?: string; notes?: string }) =>
    request<any>(`/delivery/orders/${orderId}/dispatch`, { method: 'POST', body: JSON.stringify(data || {}) }),
  trackDelivery: (orderId: string) => request<any>(`/delivery/orders/${orderId}/track`, { method: 'POST' }),
  getDeliveryOverview: () => request<any>('/delivery/overview'),

  // ── Platform admin console (SUPER_ADMIN only, cross-tenant) ──
  getPlatformOverview: () => request<any>('/platform/overview'),
  getPlatformOrganizations: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/platform/organizations${query}`);
  },
  assignPlatformPlan: (orgId: string, data: { platformPlanId: string | null; startTrial?: boolean }) =>
    request<any>(`/platform/organizations/${orgId}/plan`, { method: 'POST', body: JSON.stringify(data) }),
  suspendOrganization: (id: string) => request<any>(`/platform/organizations/${id}/suspend`, { method: 'POST' }),
  restoreOrganization: (id: string) => request<any>(`/platform/organizations/${id}/restore`, { method: 'POST' }),
  cancelOrganization: (id: string) => request<any>(`/platform/organizations/${id}/cancel`, { method: 'POST' }),
  archiveOrganization: (id: string) => request<any>(`/platform/organizations/${id}/archive`, { method: 'POST' }),
  reinstateOrganization: (id: string) => request<any>(`/platform/organizations/${id}/reinstate`, { method: 'POST' }),
  purgeOrganization: (id: string, confirm: string) =>
    request<any>(`/platform/organizations/${id}/purge`, { method: 'POST', body: JSON.stringify({ confirm }) }),
  recordPlatformPayment: (orgId: string, data: { amount: number; months?: number; method?: string; reference?: string; currency?: string }) =>
    request<any>(`/platform/organizations/${orgId}/payments`, { method: 'POST', body: JSON.stringify(data) }),
  getPlatformUsers: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/platform/users${query}`);
  },
  createPlatformUser: (data: { name: string; email: string; password: string; role: string; organizationId: string }) =>
    request<any>('/platform/users', { method: 'POST', body: JSON.stringify(data) }),
  deactivatePlatformUser: (id: string) => request<any>(`/platform/users/${id}/deactivate`, { method: 'POST' }),
  reactivatePlatformUser: (id: string) => request<any>(`/platform/users/${id}/reactivate`, { method: 'POST' }),
  // Operator-side credential reset for a tenant account. Returns the generated
  // password exactly once and revokes the target's live sessions.
  resetPlatformUserPassword: (id: string, data?: { password?: string; confirm?: string }) =>
    request<any>(`/platform/users/${id}/reset-password`, { method: 'POST', body: JSON.stringify(data || {}) }),
  // Tenant self-serve SaaS-tier checkout. Returns { url, mode } where mode is
  // 'session' (live Stripe Checkout Session) or 'payment_link' (keyless fallback).
  billingCheckout: (planCode: string, data?: { interval?: 'MONTH' | 'YEAR'; startTrial?: boolean }) =>
    request<any>('/billing/checkout', { method: 'POST', body: JSON.stringify({ planCode, ...data }) }),
  getPlatformPlans: () => request<any>('/platform/plans'),
  createPlatformPlan: (data: any) => request<any>('/platform/plans', { method: 'POST', body: JSON.stringify(data) }),
  updatePlatformPlan: (id: string, data: any) =>
    request<any>(`/platform/plans/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  getPlatformPayments: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/platform/payments${query}`);
  },
  // Refund of a tenant's platform fee (the operator's own money, not a merchant
  // refund). A reason is mandatory server-side.
  refundPlatformPayment: (id: string, data: { amount?: number; reason: string }) =>
    request<any>(`/platform/payments/${id}/refund`, { method: 'POST', body: JSON.stringify(data) }),
  getPlatformRevenue: (months = 12) => request<any>(`/platform/revenue?months=${months}`),
  getPlatformHistory: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/platform/history${query}`);
  },
  // ── Platform error feed: which faults happened and who hit them ──
  getPlatformErrors: (params?: Record<string, string>) => {
    const query = params ? '?' + new URLSearchParams(params).toString() : '';
    return request<any>(`/platform/errors${query}`);
  },
  getPlatformError: (id: string) => request<any>(`/platform/errors/${id}`),
  ackPlatformError: (id: string) => request<any>(`/platform/errors/${id}/ack`, { method: 'POST' }),
  prunePlatformErrors: (days = 14) =>
    request<any>('/platform/errors/prune', { method: 'POST', body: JSON.stringify({ days }) }),
  // ── Global off switch (no restart, no redeploy) ──
  getPlatformMaintenance: () => request<any>('/platform/maintenance'),
  setPlatformMaintenance: (data: { enabled: boolean; message?: string; until?: string | null; confirm?: string }) =>
    request<any>('/platform/maintenance', { method: 'POST', body: JSON.stringify(data) }),
  // ── Read-only drill-down into one tenant ──
  getPlatformInsight: (orgId: string) => request<any>(`/platform/organizations/${orgId}/insight`),

  // ═══════════════════════════════════════════════════════════
  //  COMPETITOR-PARITY SURFACE
  // ═══════════════════════════════════════════════════════════

  // ── Weighed selling / PLU (§6) ──
  scanCode: (code: string, mode: 'WEIGHT' | 'PRICE' = 'WEIGHT') =>
    request<any>(`/products/scan/${encodeURIComponent(code)}?mode=${mode}`),
  lookupPlu: (plu: string) => request<any>(`/products/plu/${encodeURIComponent(plu)}`),

  // ── Age verification (§6) ──
  getAgePolicy: () => request<any>('/age-verifications/policy'),
  createAgeVerification: (data: {
    method?: 'MANUAL_DOB' | 'ID_SCAN' | 'SUPERVISOR_OVERRIDE';
    birthDate?: string | null;
    documentType?: string | null;
    documentLast4?: string | null;
    customerId?: string | null;
    orderId?: string | null;
    deviceId?: string | null;
    items?: { productId: string; name?: string; ageRestricted?: boolean; minAge?: number | null }[];
    notes?: string | null;
  }) => request<any>('/age-verifications', { method: 'POST', body: JSON.stringify(data) }),
  getAgeVerifications: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/age-verifications${q}`);
  },

  // ── Recipes / bill of materials (§17) ──
  getRecipes: () => request<any>('/recipes'),
  getRecipe: (productId: string) => request<any>(`/recipes/${productId}`),
  saveRecipe: (productId: string, data: any) =>
    request<any>(`/recipes/${productId}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteRecipe: (productId: string) => request<any>(`/recipes/${productId}`, { method: 'DELETE' }),
  previewRecipeDepletion: (productId: string, qty = 1) =>
    request<any>(`/recipes/${productId}/depletion-preview?qty=${qty}`),

  // ── Labour: roster, availability, time off, swaps, payroll ──
  getSchedules: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/labor/schedules${q}`);
  },
  createSchedule: (data: any) => request<any>('/labor/schedules', { method: 'POST', body: JSON.stringify(data) }),
  updateSchedule: (id: string, data: any) =>
    request<any>(`/labor/schedules/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteSchedule: (id: string) => request<any>(`/labor/schedules/${id}`, { method: 'DELETE' }),
  publishSchedules: (data: { ids?: string[]; from?: string; to?: string; includeAvailabilityWarnings?: boolean }) =>
    request<any>('/labor/schedules/publish', { method: 'POST', body: JSON.stringify(data) }),
  getScheduleConflicts: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/labor/conflicts${q}`);
  },
  getAvailability: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/labor/availability${q}`);
  },
  setAvailability: (employeeId: string, data: { windows: any[] }) =>
    request<any>(`/labor/availability/${employeeId}`, { method: 'PUT', body: JSON.stringify(data) }),
  getTimeOff: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/labor/time-off${q}`);
  },
  requestTimeOff: (data: any) => request<any>('/labor/time-off', { method: 'POST', body: JSON.stringify(data) }),
  decideTimeOff: (id: string, data: { status: 'APPROVED' | 'DECLINED'; reason?: string }) =>
    request<any>(`/labor/time-off/${id}/decision`, { method: 'PUT', body: JSON.stringify(data) }),
  getShiftSwaps: () => request<any>('/labor/swaps'),
  requestShiftSwap: (data: any) => request<any>('/labor/swaps', { method: 'POST', body: JSON.stringify(data) }),
  decideShiftSwap: (id: string, data: { status: 'APPROVED' | 'DECLINED' | 'WITHDRAWN'; toEmployeeId?: string }) =>
    request<any>(`/labor/swaps/${id}/decision`, { method: 'PUT', body: JSON.stringify(data) }),
  checkCoverage: (data: any) => request<any>('/labor/coverage/check', { method: 'POST', body: JSON.stringify(data) }),
  getPayrollPreview: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/labor/payroll/preview${q}`);
  },
  runPayroll: (data: { from: string; to: string; currency?: string }) =>
    request<any>('/labor/payroll/runs', { method: 'POST', body: JSON.stringify(data) }),
  getPayrollRuns: () => request<any>('/labor/payroll/runs'),
  getLaborSummary: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/labor/summary${q}`);
  },

  // ── Tips: pooling rules + distributions ──
  getTipRules: () => request<any>('/tips/rules'),
  createTipRule: (data: any) => request<any>('/tips/rules', { method: 'POST', body: JSON.stringify(data) }),
  updateTipRule: (id: string, data: any) =>
    request<any>(`/tips/rules/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteTipRule: (id: string) => request<any>(`/tips/rules/${id}`, { method: 'DELETE' }),
  computeTipPool: (data: any) => request<any>('/tips/compute', { method: 'POST', body: JSON.stringify(data) }),
  getTipDistributions: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/tips/distributions${q}`);
  },
  recordTip: (data: any) => request<any>('/tips', { method: 'POST', body: JSON.stringify(data) }),
  getTips: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/tips${q}`);
  },
  getTipSummary: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/tips/summary${q}`);
  },

  // ── Card-present terminals (Stripe Terminal) ──
  getTerminalProvider: () => request<any>('/terminal/provider'),
  getTerminalConnectionToken: () => request<any>('/terminal/connection-token'),
  getTerminalReaders: (refresh = false) => request<any>(`/terminal/readers${refresh ? '?refresh=true' : ''}`),
  registerTerminalReader: (data: any) =>
    request<any>('/terminal/readers/register', { method: 'POST', body: JSON.stringify(data) }),
  updateTerminalReader: (id: string, data: any) =>
    request<any>(`/terminal/readers/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteTerminalReader: (id: string) => request<any>(`/terminal/readers/${id}`, { method: 'DELETE' }),
  chargeTerminal: (data: any) => request<any>('/terminal/charge', { method: 'POST', body: JSON.stringify(data) }),
  getPendingTerminalPayments: () => request<any>('/terminal/payments/pending'),
  captureTerminalPayment: (paymentId: string, data: { tipAmount?: number; amount?: number }) =>
    request<any>(`/terminal/payments/${paymentId}/capture`, { method: 'POST', body: JSON.stringify(data) }),
  cancelTerminalPayment: (paymentId: string) =>
    request<any>(`/terminal/payments/${paymentId}/cancel`, { method: 'POST' }),
  refundTerminalPayment: (paymentId: string, data: { amount?: number; reason?: string }) =>
    request<any>(`/terminal/payments/${paymentId}/refund`, { method: 'POST', body: JSON.stringify(data) }),

  // ── Channel connectors (Shopify / WooCommerce / BigCommerce) ──
  getChannelProviders: () => request<any>('/channels/providers'),
  getChannelConnections: () => request<any>('/channels'),
  createChannelConnection: (data: any) =>
    request<any>('/channels', { method: 'POST', body: JSON.stringify(data) }),
  updateChannelConnection: (id: string, data: any) =>
    request<any>(`/channels/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteChannelConnection: (id: string) => request<any>(`/channels/${id}`, { method: 'DELETE' }),
  testChannelConnection: (id: string) =>
    request<any>(`/channels/${id}/test`, { method: 'POST' }),
  syncChannel: (
    id: string,
    data: { direction: 'PUSH' | 'PULL'; entity: 'PRODUCTS' | 'ORDERS' | 'INVENTORY'; limit?: number; createMissing?: boolean; productIds?: string[] },
  ) => request<any>(`/channels/${id}/sync`, { method: 'POST', body: JSON.stringify(data) }),
  getChannelLogs: (id: string) => request<any>(`/channels/${id}/logs`),
  getChannelMappings: (channelId?: string) =>
    request<any>(`/channels/mappings${channelId ? `?channelId=${channelId}` : ''}`),
  createChannelMapping: (data: any) =>
    request<any>('/channels/mappings', { method: 'POST', body: JSON.stringify(data) }),
  deleteChannelMapping: (id: string) =>
    request<any>(`/channels/mappings/${id}`, { method: 'DELETE' }),

  // ── Quotes / estimates ──
  getQuotes: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/quotes${q}`);
  },
  getQuote: (id: string) => request<any>(`/quotes/${id}`),
  createQuote: (data: any) => request<any>('/quotes', { method: 'POST', body: JSON.stringify(data) }),
  updateQuote: (id: string, data: any) =>
    request<any>(`/quotes/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteQuote: (id: string) => request<any>(`/quotes/${id}`, { method: 'DELETE' }),
  setQuoteStatus: (id: string, data: { status: string; note?: string }) =>
    request<any>(`/quotes/${id}/status`, { method: 'POST', body: JSON.stringify(data) }),
  convertQuote: (id: string, data?: any) =>
    request<any>(`/quotes/${id}/convert`, { method: 'POST', body: JSON.stringify(data || {}) }),

  // ── Field service: appointments, work orders, rentals ──
  getAppointments: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/service/appointments${q}`);
  },
  getAppointmentSlots: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/service/appointments/slots${q}`);
  },
  createAppointment: (data: any) =>
    request<any>('/service/appointments', { method: 'POST', body: JSON.stringify(data) }),
  updateAppointment: (id: string, data: any) =>
    request<any>(`/service/appointments/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  setAppointmentStatus: (id: string, data: { status: string; note?: string }) =>
    request<any>(`/service/appointments/${id}/status`, { method: 'POST', body: JSON.stringify(data) }),
  getWorkOrders: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/service/work-orders${q}`);
  },
  getWorkOrder: (id: string) => request<any>(`/service/work-orders/${id}`),
  setWorkOrderStatus: (id: string, data: { status: string }) =>
    request<any>(`/service/work-orders/${id}/status`, { method: 'POST', body: JSON.stringify(data) }),
  deleteWorkOrderLine: (id: string, lineId: string) =>
    request<any>(`/service/work-orders/${id}/lines/${lineId}`, { method: 'DELETE' }),
  createWorkOrder: (data: any) =>
    request<any>('/service/work-orders', { method: 'POST', body: JSON.stringify(data) }),
  updateWorkOrder: (id: string, data: any) =>
    request<any>(`/service/work-orders/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  addWorkOrderLine: (id: string, data: any) =>
    request<any>(`/service/work-orders/${id}/lines`, { method: 'POST', body: JSON.stringify(data) }),
  getRentals: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/service/rentals${q}`);
  },
  getOverdueRentals: () => request<any>('/service/rentals/overdue'),
  createRental: (data: any) => request<any>('/service/rentals', { method: 'POST', body: JSON.stringify(data) }),
  rentOut: (id: string) => request<any>(`/service/rentals/${id}/out`, { method: 'POST' }),
  returnRental: (id: string, data: any) =>
    request<any>(`/service/rentals/${id}/return`, { method: 'POST', body: JSON.stringify(data) }),
  cancelRental: (id: string) => request<any>(`/service/rentals/${id}/cancel`, { method: 'POST' }),

  // ── Kitchen operations: stations, tickets, fire, 86, tabs ──
  getKitchenStations: () => request<any>('/restaurant/stations'),
  createKitchenStation: (data: any) =>
    request<any>('/restaurant/stations', { method: 'POST', body: JSON.stringify(data) }),
  updateKitchenStation: (id: string, data: any) =>
    request<any>(`/restaurant/stations/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteKitchenStation: (id: string) => request<any>(`/restaurant/stations/${id}`, { method: 'DELETE' }),
  createKitchenTicket: (data: any) =>
    request<any>('/restaurant/tickets', { method: 'POST', body: JSON.stringify(data) }),
  getKitchenTickets: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/restaurant/tickets${q}`);
  },
  fireCourse: (ticketId: string, data: { course?: number }) =>
    request<any>(`/restaurant/tickets/${ticketId}/fire`, { method: 'POST', body: JSON.stringify(data) }),
  advanceTicket: (ticketId: string, data: { status?: string }) =>
    request<any>(`/restaurant/tickets/${ticketId}/advance`, { method: 'POST', body: JSON.stringify(data) }),
  setTicketItemStatus: (ticketId: string, itemId: string, data: { status: string }) =>
    request<any>(`/restaurant/tickets/${ticketId}/items/${itemId}`, { method: 'PUT', body: JSON.stringify(data) }),
  getStationQueue: (stationId: string) => request<any>(`/restaurant/stations/${stationId}/queue`),
  eightySixItem: (productId: string, data: { available: boolean }) =>
    request<any>(`/restaurant/menu/${productId}/86`, { method: 'POST', body: JSON.stringify(data) }),
  getTabs: () => request<any>('/restaurant/tabs'),
  openTab: (data: any) => request<any>('/restaurant/tabs', { method: 'POST', body: JSON.stringify(data) }),
  closeTab: (orderId: string, force = false) =>
    request<any>(`/restaurant/tabs/${orderId}/close${force ? '?force=true' : ''}`, { method: 'POST' }),
  mergeTables: (tableId: string, data: { fromTableId: string }) =>
    request<any>(`/restaurant/tables/${tableId}/merge`, { method: 'POST', body: JSON.stringify(data) }),
  transferTable: (tableId: string, data: { toTableId: string }) =>
    request<any>(`/restaurant/tables/${tableId}/transfer`, { method: 'POST', body: JSON.stringify(data) }),

  // ── Kiosk + customer display (token-authenticated, no login) ──
  getKioskSessions: () => request<any>('/kiosk/sessions'),
  pairKiosk: (data: { label: string; mode: 'KIOSK' | 'CUSTOMER_DISPLAY'; registerId?: string | null }) =>
    request<any>('/kiosk/sessions', { method: 'POST', body: JSON.stringify(data) }),
  revokeKiosk: (id: string) => request<any>(`/kiosk/sessions/${id}`, { method: 'DELETE' }),
  kioskBootstrap: (token: string) => request<any>(`/kiosk/session/${token}/bootstrap`),
  kioskHeartbeat: (token: string) =>
    request<any>(`/kiosk/session/${token}/heartbeat`, { method: 'POST' }),
  kioskSubmitOrder: (token: string, data: any) =>
    request<any>(`/kiosk/session/${token}/order`, { method: 'POST', body: JSON.stringify(data) }),
  kioskPushCart: (token: string, data: any) =>
    request<any>(`/kiosk/session/${token}/cart`, { method: 'PUT', body: JSON.stringify(data) }),
  kioskGetCart: (token: string) => request<any>(`/kiosk/session/${token}/cart`),

  // ── Custom report builder (§16) ──
  getReportSources: () => request<any>('/reports/sources'),
  runReport: (data: any) => request<any>('/reports/run', { method: 'POST', body: JSON.stringify(data) }),
  getReportDefinitions: () => request<any>('/reports/definitions'),
  createReportDefinition: (data: any) =>
    request<any>('/reports/definitions', { method: 'POST', body: JSON.stringify(data) }),
  updateReportDefinition: (id: string, data: any) =>
    request<any>(`/reports/definitions/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteReportDefinition: (id: string) =>
    request<any>(`/reports/definitions/${id}`, { method: 'DELETE' }),
  runReportDefinition: (id: string, params?: { format?: 'json' | 'csv' }) =>
    request<any>(`/reports/definitions/${id}/run${params?.format ? `?format=${params.format}` : ''}`, { method: 'POST' }),
  getReportRuns: () => request<any>('/reports/runs'),

  // ── Promotions engine (§19) ──
  getActivePromotions: (channel?: string) =>
    request<any>(`/marketing/promotions/active${channel ? `?channel=${channel}` : ''}`),
  planPromotions: (data: { lines: any[]; channel?: string; at?: string }) =>
    request<any>('/marketing/promotions/plan', { method: 'POST', body: JSON.stringify(data) }),
  applyPromotions: (orderId: string) =>
    request<any>(`/marketing/promotions/apply/${orderId}`, { method: 'POST' }),

  // ── Loyalty tiers (§8) ──
  getLoyaltyTiers: (programId?: string) =>
    request<any>(`/loyalty/tiers${programId ? `?programId=${programId}` : ''}`),
  createLoyaltyTier: (data: any) =>
    request<any>('/loyalty/tiers', { method: 'POST', body: JSON.stringify(data) }),
  updateLoyaltyTier: (id: string, data: any) =>
    request<any>(`/loyalty/tiers/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteLoyaltyTier: (id: string) => request<any>(`/loyalty/tiers/${id}`, { method: 'DELETE' }),
  evaluateLoyaltyTiers: (programId?: string) =>
    request<any>('/loyalty/tiers/evaluate', { method: 'POST', body: JSON.stringify({ programId }) }),
  getCustomerLoyaltyStatus: (customerId: string) =>
    request<any>(`/loyalty/customers/${customerId}/status`),

  // ── Backorders / special orders ──
  getBackorders: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/orders/backorders${q}`);
  },
  getBackorderSummary: () => request<any>('/orders/backorders/summary'),
  createBackorder: (data: any) =>
    request<any>('/orders/backorders', { method: 'POST', body: JSON.stringify(data) }),
  fulfillBackorder: (id: string, data: { quantity?: number; notes?: string }) =>
    request<any>(`/orders/backorders/${id}/fulfill`, { method: 'POST', body: JSON.stringify(data) }),
  notifyBackorder: (id: string) =>
    request<any>(`/orders/backorders/${id}/notify`, { method: 'POST' }),
  cancelBackorder: (id: string, data?: { notes?: string }) =>
    request<any>(`/orders/backorders/${id}/cancel`, { method: 'POST', body: JSON.stringify(data || {}) }),

  // ── Reliability console: SLOs, error budgets, incidents, SLA credits (§39) ──
  // Platform-operator endpoints; a tenant session gets 403, which the UI shows
  // as "operated by the platform" rather than an error.
  getSlo: () => request<any>('/slo'),
  getSloObservability: () => request<any>('/slo/observability'),
  getSloLatency: (days = 7) => request<any>(`/slo/latency?days=${days}`),
  getSloHistory: (sli: string, days = 30) => request<any>(`/slo/history/${sli}?days=${days}`),
  getIncidents: (limit = 50) => request<any>(`/slo/incidents?limit=${limit}`),
  createIncident: (data: any) =>
    request<any>('/slo/incidents', { method: 'POST', body: JSON.stringify(data) }),
  endIncident: (id: string, endedAt?: string) =>
    request<any>(`/slo/incidents/${id}/end`, { method: 'PUT', body: JSON.stringify(endedAt ? { endedAt } : {}) }),
  getProbeSummary: (hours = 24) => request<any>(`/slo/probe/summary?hours=${hours}`),
  getRecentProbes: (limit = 50) => request<any>(`/slo/probe/recent?limit=${limit}`),
  /**
   * Outside-in probe ingest. The server accepts the shared PROBE_TOKEN and no
   * session, so this exists for an operator who has the token (the CI runner in
   * scripts/outside-in.mjs posts the same shape); it is not a console action.
   */
  recordProbe: (data: any, probeToken?: string) =>
    request<any>('/slo/probe', {
      method: 'POST',
      headers: probeToken ? { 'X-Probe-Token': probeToken } : {},
      body: JSON.stringify(data),
    }),
  getSlaCredits: (organizationId?: string) =>
    request<any>(`/slo/credits${organizationId ? `?organizationId=${organizationId}` : ''}`),
  proposeSlaCredits: (data: { periodStart: string; periodEnd: string }) =>
    request<any>('/slo/credits/propose', { method: 'POST', body: JSON.stringify(data) }),
  setSlaCreditStatus: (id: string, status: string) =>
    request<any>(`/slo/credits/${id}/status`, { method: 'PUT', body: JSON.stringify({ status }) }),

  // ── Network-defense console: IP verdicts, anomalies, edge blocklist (§37) ──
  getSecurityOverview: (hours = 6) => request<any>(`/security/overview?hours=${hours}`),
  getSecurityConfig: () => request<any>('/security/config'),
  getIpVerdicts: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/security/verdicts${q}`);
  },
  getAnomalyAlerts: (params?: Record<string, string>) => {
    const q = params ? `?${new URLSearchParams(params).toString()}` : '';
    return request<any>(`/security/anomalies${q}`);
  },
  banIp: (ip: string, data: { level: string; note?: string; untilMs?: number }) =>
    request<any>(`/security/verdicts/${encodeURIComponent(ip)}/ban`, { method: 'POST', body: JSON.stringify(data) }),
  clearIpVerdict: (ip: string) =>
    request<any>(`/security/verdicts/${encodeURIComponent(ip)}`, { method: 'DELETE' }),
  resolveAnomaly: (id: string) => request<any>(`/security/anomalies/${id}/resolve`, { method: 'PUT' }),
  getEdgeBlocklist: (cap = 1000) => request<any>(`/security/blocklist?cap=${cap}`),
  runNetworkDetection: () => request<any>('/security/run-detect', { method: 'POST' }),
  /**
   * The raw CIDR text the edge consumes (AWS WAF IP set / CloudFront). Fetched
   * as text because `request` parses JSON; returns null when the session is not
   * permitted to see it.
   */
  getEdgeBlocklistText: async (cap = 1000): Promise<string | null> => {
    try {
      const token = getToken();
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const res = await fetch(`${API_BASE}/security/blocklist.txt?cap=${cap}`, { headers, credentials: 'include' });
      if (!res.ok) return null;
      return await res.text();
    } catch {
      return null;
    }
  },

  // ── Payments operations: merchant processing pricing ──────────────────────
  // Versioned plans, transparent cost decomposition, statement rollups. Every
  // number comes from the server's pure pricing module; nothing is recomputed
  // in the browser, so a quote on screen is the quote the ledger will hold.
  getProcessingPlans: (params?: Query) => request<any>(`/processing/plans${qs(params)}`),
  getCurrentProcessingPlan: (at?: string) =>
    request<any>(`/processing/plans/current${qs({ at })}`),
  getProcessingPlan: (id: string) => request<any>(`/processing/plans/${id}`),
  createProcessingPlan: (data: any) =>
    request<any>('/processing/plans', { method: 'POST', body: JSON.stringify(data) }),
  updateProcessingPlan: (id: string, data: any) =>
    request<any>(`/processing/plans/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  acknowledgeProcessingPlan: (id: string, data?: any) =>
    request<any>(`/processing/plans/${id}/acknowledge`, { method: 'POST', body: JSON.stringify(data || {}) }),
  estimateProcessing: (data: any) =>
    request<any>('/processing/estimate', { method: 'POST', body: JSON.stringify(data) }),
  compareProcessing: (data: any) =>
    request<any>('/processing/compare', { method: 'POST', body: JSON.stringify(data) }),
  assessProcessingLevel: (data: any) =>
    request<any>('/processing/level-assess', { method: 'POST', body: JSON.stringify(data) }),
  getCardCostLines: (params?: Query) => request<any>(`/processing/costs${qs(params)}`),
  getProcessingStatement: (period?: string) =>
    request<any>(`/processing/statement${qs({ period })}`),
  backfillCardCosts: (data?: any) =>
    request<any>('/processing/costs/backfill', { method: 'POST', body: JSON.stringify(data || {}) }),
  getProcessingOverview: () => request<any>('/processing/overview'),

  // ── Payments operations: card vault & mandates ────────────────────────────
  // Tokens only — the vault never sees or stores a PAN, which is what keeps a
  // stored-card recharge inside SAQ-A scope.
  getSavedCards: (params?: Query) => request<any>(`/cards${qs(params)}`),
  getSavedCard: (id: string) => request<any>(`/cards/${id}`),
  attachCard: (data: any) => request<any>('/cards', { method: 'POST', body: JSON.stringify(data) }),
  updateSavedCard: (id: string, data: any) =>
    request<any>(`/cards/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  detachCard: (id: string, data?: any) =>
    request<any>(`/cards/${id}/detach`, { method: 'POST', body: JSON.stringify(data || {}) }),
  getExpiringCards: (months = 2) => request<any>(`/cards/expiring${qs({ months })}`),
  getCardVaultOverview: () => request<any>('/cards/overview'),
  getCardMandates: (params?: Query) => request<any>(`/cards/mandates${qs(params)}`),
  createCardMandate: (data: any) =>
    request<any>('/cards/mandates', { method: 'POST', body: JSON.stringify(data) }),
  revokeCardMandate: (id: string, data?: any) =>
    request<any>(`/cards/mandates/${id}/revoke`, { method: 'POST', body: JSON.stringify(data || {}) }),
  authorizeCard: (data: any) =>
    request<any>('/cards/authorize', { method: 'POST', body: JSON.stringify(data) }),

  // ── Payments operations: fee programs (surcharge / cash discount) ─────────
  getFeePrograms: (params?: Query) => request<any>(`/fee-programs${qs(params)}`),
  createFeeProgram: (data: any) =>
    request<any>('/fee-programs', { method: 'POST', body: JSON.stringify(data) }),
  updateFeeProgram: (id: string, data: any) =>
    request<any>(`/fee-programs/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  setFeeProgramStatus: (id: string, status: string) =>
    request<any>(`/fee-programs/${id}/status`, { method: 'POST', body: JSON.stringify({ status }) }),
  getFeeProgramDisclosures: (id: string) => request<any>(`/fee-programs/${id}/disclosures`),
  getFeeProgramRules: () => request<any>('/fee-programs/rules'),
  getFeeProgramAvailability: (params?: Query) =>
    request<any>(`/fee-programs/availability${qs(params)}`),
  quoteFeeProgram: (data: any) =>
    request<any>('/fee-programs/quote', { method: 'POST', body: JSON.stringify(data) }),
  refundFeeProgramPart: (data: any) =>
    request<any>('/fee-programs/refund-part', { method: 'POST', body: JSON.stringify(data) }),
  getFeeProgramEconomics: (data: any) =>
    request<any>('/fee-programs/economics', { method: 'POST', body: JSON.stringify(data) }),

  // ── Payments operations: tender policies (EBT/FSA/HSA, cash back, checks) ──
  getTenderConfig: () => request<any>('/tenders/config'),
  updateTenderConfig: (data: any) =>
    request<any>('/tenders/config', { method: 'PUT', body: JSON.stringify(data) }),
  getTenderCatalogue: () => request<any>('/tenders/catalogue'),
  checkTenderEligibility: (data: any) =>
    request<any>('/tenders/eligibility', { method: 'POST', body: JSON.stringify(data) }),
  splitTenderPayment: (data: any) =>
    request<any>('/tenders/split', { method: 'POST', body: JSON.stringify(data) }),
  quoteCashBack: (data: any) =>
    request<any>('/tenders/cashback', { method: 'POST', body: JSON.stringify(data) }),
  evaluateCheckAcceptance: (data: any) =>
    request<any>('/tenders/check', { method: 'POST', body: JSON.stringify(data) }),
  validateTenderTally: (data: any) =>
    request<any>('/tenders/validate', { method: 'POST', body: JSON.stringify(data) }),

  // ── Payments operations: dispute representment ────────────────────────────
  getDisputeQueue: (params?: Query) => request<any>(`/disputes/queue${qs(params)}`),
  getDisputeDeadlines: (params?: Query) => request<any>(`/disputes/deadlines${qs(params)}`),
  getDisputeOverview: () => request<any>('/disputes/overview'),
  getDisputeWindows: (days?: number) => request<any>(`/disputes/windows${qs({ days })}`),
  getDisputeCase: (id: string) => request<any>(`/disputes/${id}`),
  createDisputeCase: (data: any) =>
    request<any>('/disputes', { method: 'POST', body: JSON.stringify(data) }),
  importDisputeCases: (data: any) =>
    request<any>('/disputes/import', { method: 'POST', body: JSON.stringify(data) }),
  updateDisputeCase: (id: string, data: any) =>
    request<any>(`/disputes/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  addDisputeEvidence: (id: string, data: any) =>
    request<any>(`/disputes/${id}/evidence`, { method: 'POST', body: JSON.stringify(data) }),
  deleteDisputeEvidence: (id: string, evidenceId: string) =>
    request<any>(`/disputes/${id}/evidence/${evidenceId}`, { method: 'DELETE' }),
  harvestDisputeEvidence: (id: string, data?: any) =>
    request<any>(`/disputes/${id}/harvest`, { method: 'POST', body: JSON.stringify(data || {}) }),
  buildDisputePacket: (id: string, data?: any) =>
    request<any>(`/disputes/${id}/packet`, { method: 'POST', body: JSON.stringify(data || {}) }),
  submitDisputeCase: (id: string, data?: any) =>
    request<any>(`/disputes/${id}/submit`, { method: 'POST', body: JSON.stringify(data || {}) }),
  recordDisputeOutcome: (id: string, data: any) =>
    request<any>(`/disputes/${id}/outcome`, { method: 'POST', body: JSON.stringify(data) }),

  // ── Payments operations: pre-dispute alerts (ethoca-style) ────────────────
  getPreDisputeAlerts: (params?: Query) => request<any>(`/pre-dispute${qs(params)}`),
  getPreDisputeAlert: (id: string) => request<any>(`/pre-dispute/${id}`),
  getPreDisputeOverview: (params?: Query) => request<any>(`/pre-dispute/overview${qs(params)}`),
  getExpiringPreDisputeAlerts: (hours?: number) =>
    request<any>(`/pre-dispute/expiring${qs({ hours })}`),
  ingestPreDisputeAlert: (data: any) =>
    request<any>('/pre-dispute/ingest', { method: 'POST', body: JSON.stringify(data) }),
  sweepPreDisputeAlerts: (data?: any) =>
    request<any>('/pre-dispute/sweep', { method: 'POST', body: JSON.stringify(data || {}) }),
  linkPreDisputeAlert: (id: string, data: any) =>
    request<any>(`/pre-dispute/${id}/link`, { method: 'POST', body: JSON.stringify(data) }),
  actOnPreDisputeAlert: (id: string, data: any) =>
    request<any>(`/pre-dispute/${id}/action`, { method: 'POST', body: JSON.stringify(data) }),
  applyPreDisputeAlert: (id: string, data?: any) =>
    request<any>(`/pre-dispute/${id}/apply`, { method: 'POST', body: JSON.stringify(data || {}) }),

  // ── Payments operations: payout scheduling, destinations & reserves ───────
  getPayoutPolicy: () => request<any>('/payouts/policy'),
  updatePayoutPolicy: (data: any) =>
    request<any>('/payouts/policy', { method: 'PUT', body: JSON.stringify(data) }),
  getPayoutSchedule: (params?: Query) => request<any>(`/payouts/schedule${qs(params)}`),
  quotePayoutSpeed: (data: any) =>
    request<any>('/payouts/quote', { method: 'POST', body: JSON.stringify(data) }),
  planPayoutRun: (data: any) =>
    request<any>('/payouts/plan', { method: 'POST', body: JSON.stringify(data) }),
  getPayoutRuns: (params?: Query) => request<any>(`/payouts${qs(params)}`),
  getPayoutRun: (id: string) => request<any>(`/payouts/${id}`),
  getPayoutOverview: () => request<any>('/payouts/overview'),
  setPayoutRunStatus: (id: string, data: any) =>
    request<any>(`/payouts/${id}/status`, { method: 'POST', body: JSON.stringify(data) }),
  retryPayoutRun: (id: string, data?: any) =>
    request<any>(`/payouts/${id}/retry`, { method: 'POST', body: JSON.stringify(data || {}) }),
  cancelPayoutRun: (id: string, data?: any) =>
    request<any>(`/payouts/${id}/cancel`, { method: 'POST', body: JSON.stringify(data || {}) }),
  getPayoutDestinations: (params?: Query) => request<any>(`/payouts/destinations${qs(params)}`),
  createPayoutDestination: (data: any) =>
    request<any>('/payouts/destinations', { method: 'POST', body: JSON.stringify(data) }),
  verifyPayoutDestination: (id: string, data?: any) =>
    request<any>(`/payouts/destinations/${id}/verify`, { method: 'POST', body: JSON.stringify(data || {}) }),
  makeDefaultPayoutDestination: (id: string) =>
    request<any>(`/payouts/destinations/${id}/default`, { method: 'POST' }),
  getPayoutReserve: (params?: Query) => request<any>(`/payouts/reserve${qs(params)}`),
  sweepPayoutReserve: (data?: any) =>
    request<any>('/payouts/reserve/sweep', { method: 'POST', body: JSON.stringify(data || {}) }),
  applyPayoutReserve: (data: any) =>
    request<any>('/payouts/reserve/apply', { method: 'POST', body: JSON.stringify(data) }),

  // ── Payments operations: acquirer catalogue, routing & failover ───────────
  getAcquirerCatalogue: () => request<any>('/acquirers/catalogue'),
  syncAcquirerCatalogue: (data?: any) =>
    request<any>('/acquirers/catalogue/sync', { method: 'POST', body: JSON.stringify(data || {}) }),
  getAcquirers: () => request<any>('/acquirers'),
  getAcquirer: (id: string) => request<any>(`/acquirers/${id}`),
  createAcquirer: (data: any) =>
    request<any>('/acquirers', { method: 'POST', body: JSON.stringify(data) }),
  updateAcquirer: (id: string, data: any) =>
    request<any>(`/acquirers/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteAcquirer: (id: string) => request<any>(`/acquirers/${id}`, { method: 'DELETE' }),
  selectAcquirer: (data: any) =>
    request<any>('/acquirers/select', { method: 'POST', body: JSON.stringify(data) }),
  compareAcquirers: (data: any) =>
    request<any>('/acquirers/compare', { method: 'POST', body: JSON.stringify(data) }),
  recordAcquirerOutcome: (data: any) =>
    request<any>('/acquirers/outcome', { method: 'POST', body: JSON.stringify(data) }),
  getAcquirerFailover: (windowHours?: number) =>
    request<any>(`/acquirers/failover${qs({ windowHours })}`),
  getAcquirerHealth: () => request<any>('/acquirers/health'),

  // ── Payments operations: merchant underwriting (KYB) ──────────────────────
  getMccCatalogue: (params?: Query) => request<any>(`/onboarding/mcc${qs(params)}`),
  getMccDetail: (code: string) => request<any>(`/onboarding/mcc/${encodeURIComponent(code)}`),
  buildStatementDescriptor: (data: any) =>
    request<any>('/onboarding/descriptor', { method: 'POST', body: JSON.stringify(data) }),
  getOnboardingSummary: () => request<any>('/onboarding/summary'),
  getKybRecheckQueue: () => request<any>('/onboarding/recheck'),
  scoreMerchantApplication: (data: any) =>
    request<any>('/onboarding/score', { method: 'POST', body: JSON.stringify(data) }),
  getMerchantApplications: (params?: Query) => request<any>(`/onboarding${qs(params)}`),
  getMerchantApplication: (id: string) => request<any>(`/onboarding/${id}`),
  createMerchantApplication: (data: any) =>
    request<any>('/onboarding', { method: 'POST', body: JSON.stringify(data) }),
  updateMerchantApplication: (id: string, data: any) =>
    request<any>(`/onboarding/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  addMerchantOwner: (id: string, data: any) =>
    request<any>(`/onboarding/${id}/owners`, { method: 'POST', body: JSON.stringify(data) }),
  addApplicationDocuments: (id: string, data: any) =>
    request<any>(`/onboarding/${id}/documents`, { method: 'POST', body: JSON.stringify(data) }),
  screenMerchantApplication: (id: string, data?: any) =>
    request<any>(`/onboarding/${id}/screening`, { method: 'POST', body: JSON.stringify(data || {}) }),
  submitMerchantApplication: (id: string, data?: any) =>
    request<any>(`/onboarding/${id}/submit`, { method: 'POST', body: JSON.stringify(data || {}) }),
  decideMerchantApplication: (id: string, data: any) =>
    request<any>(`/onboarding/${id}/decision`, { method: 'POST', body: JSON.stringify(data) }),
  recheckMerchantApplication: (id: string, data?: any) =>
    request<any>(`/onboarding/${id}/recheck`, { method: 'POST', body: JSON.stringify(data || {}) }),

  // ── Payments operations: terminal fleet ──────────────────────────────────
  getTerminalModels: (params?: Query) => request<any>(`/fleet/models${qs(params)}`),
  syncTerminalModels: (data?: any) =>
    request<any>('/fleet/models/sync', { method: 'POST', body: JSON.stringify(data || {}) }),
  getFleetSummary: (months?: number) => request<any>(`/fleet/summary${qs({ months })}`),
  getTerminalUnits: (params?: Query) => request<any>(`/fleet${qs(params)}`),
  getTerminalUnit: (id: string) => request<any>(`/fleet/${id}`),
  createTerminalUnit: (data: any) =>
    request<any>('/fleet', { method: 'POST', body: JSON.stringify(data) }),
  updateTerminalUnit: (id: string, data: any) =>
    request<any>(`/fleet/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteTerminalUnit: (id: string) => request<any>(`/fleet/${id}`, { method: 'DELETE' }),
  intakeTerminalUnits: (data: any) =>
    request<any>('/fleet/intake', { method: 'POST', body: JSON.stringify(data) }),
  recordTerminalHeartbeat: (data: any) =>
    request<any>('/fleet/heartbeat', { method: 'POST', body: JSON.stringify(data) }),
  setTerminalUnitStatus: (id: string, data: any) =>
    request<any>(`/fleet/${id}/status`, { method: 'POST', body: JSON.stringify(data) }),
  getFleetRmaCases: (params?: Query) => request<any>(`/fleet/rma${qs(params)}`),
  openTerminalRma: (id: string, data: any) =>
    request<any>(`/fleet/${id}/rma`, { method: 'POST', body: JSON.stringify(data) }),
  setFleetRmaStatus: (caseId: string, data: any) =>
    request<any>(`/fleet/rma/${caseId}/status`, { method: 'POST', body: JSON.stringify(data) }),

  // ── Payments operations: channel partners, residuals & ISV share ─────────
  getChannelPartners: (params?: Query) => request<any>(`/partners${qs(params)}`),
  getChannelPartner: (id: string) => request<any>(`/partners/${id}`),
  createChannelPartner: (data: any) =>
    request<any>('/partners', { method: 'POST', body: JSON.stringify(data) }),
  updateChannelPartner: (id: string, data: any) =>
    request<any>(`/partners/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  getPartnerPortfolio: (params?: Query) => request<any>(`/partners/portfolio${qs(params)}`),
  getResidualAccruals: (params?: Query) => request<any>(`/partners/accruals${qs(params)}`),
  getResidualAccrualStatement: (id: string) => request<any>(`/partners/accruals/${id}/statement`),
  setResidualAccrualStatus: (id: string, data: any) =>
    request<any>(`/partners/accruals/${id}/status`, { method: 'POST', body: JSON.stringify(data) }),
  accruePartnerResiduals: (data?: any) =>
    request<any>('/partners/accrue', { method: 'POST', body: JSON.stringify(data || {}) }),
  recordIsvRevenueEvents: (data: any) =>
    request<any>('/partners/isv/events', { method: 'POST', body: JSON.stringify(data) }),
  settleIsvRevenueEvents: (data?: any) =>
    request<any>('/partners/isv/settle', { method: 'POST', body: JSON.stringify(data || {}) }),
  computePartnerSplit: (data: any) =>
    request<any>('/partners/split', { method: 'POST', body: JSON.stringify(data) }),
  createPartnerReferral: (data: any) =>
    request<any>('/partners/referral', { method: 'POST', body: JSON.stringify(data) }),
  getDormantPartners: (params?: Query) => request<any>(`/partners/dormant${qs(params)}`),
  assignPartnerMerchant: (id: string, data: any) =>
    request<any>(`/partners/${id}/merchants`, { method: 'POST', body: JSON.stringify(data) }),
  unassignPartnerMerchant: (id: string, organizationId: string) =>
    request<any>(`/partners/${id}/merchants/${organizationId}`, { method: 'DELETE' }),
};
