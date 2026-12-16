import { useEffect, lazy, Suspense, Component, type ErrorInfo, type ReactNode } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useAuthStore } from './stores/authStore';
import Layout from './components/Layout';

// ─── Route-level code-splitting ─────────────────────────────────────────────
// Every page is a lazily-imported chunk, so the initial JS payload contains only
// the shell (router + Layout + auth store) plus whichever route paints first.
// Vite/Rollup emits one chunk per `import()` below and fetches it on navigation,
// which keeps the first-load bundle small and lets each page cache independently.
//
// Auth (unauthenticated shell)
const LoginPage = lazy(() => import('./pages/LoginPage'));
const PlatformLoginPage = lazy(() => import('./pages/PlatformLoginPage'));
const RegisterPage = lazy(() => import('./pages/RegisterPage'));
const ResetPasswordPage = lazy(() => import('./pages/ResetPasswordPage'));
const LegalPage = lazy(() => import('./pages/LegalPage'));
// Core operations
const POSPage = lazy(() => import('./pages/POSPage'));
const OrdersPage = lazy(() => import('./pages/OrdersPage'));
const InventoryPage = lazy(() => import('./pages/InventoryPage'));
const CustomersPage = lazy(() => import('./pages/CustomersPage'));
const RegistersPage = lazy(() => import('./pages/RegistersPage'));
const ReportsPage = lazy(() => import('./pages/ReportsPage'));
const SettingsPage = lazy(() => import('./pages/SettingsPage'));
const ReceiptPage = lazy(() => import('./pages/ReceiptPage'));
const PublicReceiptPage = lazy(() => import('./pages/PublicReceiptPage'));
const AuditLogPage = lazy(() => import('./pages/AuditLogPage'));
// Verticals & back office
const RestaurantPage = lazy(() => import('./pages/RestaurantPage'));
const LoyaltyPage = lazy(() => import('./pages/LoyaltyPage'));
const AccountingPage = lazy(() => import('./pages/AccountingPage'));
const EmployeesPage = lazy(() => import('./pages/EmployeesPage'));
const SuppliersPage = lazy(() => import('./pages/SuppliersPage'));
const PurchasingPage = lazy(() => import('./pages/PurchasingPage'));
const StorefrontPage = lazy(() => import('./pages/StorefrontPage'));
const LabelsPage = lazy(() => import('./pages/LabelsPage'));
const DeliveryPage = lazy(() => import('./pages/DeliveryPage'));
const RetailPage = lazy(() => import('./pages/RetailPage'));
const CommercePage = lazy(() => import('./pages/CommercePage'));
const CatalogPage = lazy(() => import('./pages/CatalogPage'));
// Platform, integrations & intelligence
const WebhooksPage = lazy(() => import('./pages/WebhooksPage'));
const AIInsightsPage = lazy(() => import('./pages/AIInsightsPage'));
const PaymentsPage = lazy(() => import('./pages/PaymentsPage'));
const MarketingPage = lazy(() => import('./pages/MarketingPage'));
const CopilotPage = lazy(() => import('./pages/CopilotPage'));
const TransfersPage = lazy(() => import('./pages/TransfersPage'));
const DevicesPage = lazy(() => import('./pages/DevicesPage'));
const HardwarePage = lazy(() => import('./pages/HardwarePage'));
const PermissionsPage = lazy(() => import('./pages/PermissionsPage'));
const SyncPage = lazy(() => import('./pages/SyncPage'));
const NotificationsPage = lazy(() => import('./pages/NotificationsPage'));
// Enterprise, compliance & system
const SystemPage = lazy(() => import('./pages/SystemPage'));
const EnterprisePage = lazy(() => import('./pages/EnterprisePage'));
const DeveloperPage = lazy(() => import('./pages/DeveloperPage'));
const CompliancePage = lazy(() => import('./pages/CompliancePage'));
// §9 payment links, §17 restaurant ops, §12 AI depth, §37 fraud, media
const PaymentLinksPage = lazy(() => import('./pages/PaymentLinksPage'));
const RestaurantOpsPage = lazy(() => import('./pages/RestaurantOpsPage'));
const AIAnalyticsPage = lazy(() => import('./pages/AIAnalyticsPage'));
const FraudPage = lazy(() => import('./pages/FraudPage'));
const MediaPage = lazy(() => import('./pages/MediaPage'));
// Public, unauthenticated guest pages (payment checkout + scan-to-order)
const PayLinkPage = lazy(() => import('./pages/PayLinkPage'));
const GuestOrderPage = lazy(() => import('./pages/GuestOrderPage'));
const ShopPage = lazy(() => import('./pages/ShopPage'));
// Global-expansion surfaces: fiscal, rails, agentic ops, verticals, finance,
// agent commerce, mesh, franchise, ecosystem, benchmarking
const FiscalizationPage = lazy(() => import('./pages/FiscalizationPage'));
const RailsPage = lazy(() => import('./pages/RailsPage'));
const AgentOpsPage = lazy(() => import('./pages/AgentOpsPage'));
const VerticalsPage = lazy(() => import('./pages/VerticalsPage'));
const FinancePage = lazy(() => import('./pages/FinancePage'));
const AgentStorefrontPage = lazy(() => import('./pages/AgentStorefrontPage'));
const MeshPage = lazy(() => import('./pages/MeshPage'));
const FranchisePage = lazy(() => import('./pages/FranchisePage'));
const AppsPage = lazy(() => import('./pages/AppsPage'));
const BenchmarkPage = lazy(() => import('./pages/BenchmarkPage'));
const FxPage = lazy(() => import('./pages/FxPage'));
const SubscriptionsPage = lazy(() => import('./pages/SubscriptionsPage'));
const PricingPage = lazy(() => import('./pages/PricingPage'));
const AdminPortalPage = lazy(() => import('./pages/AdminPortalPage'));
// Competitor-parity surfaces: quoted selling, owed stock, tiered loyalty,
// card-present terminals, channel connectors, tip pools, labour, field service,
// custom reporting and self-service devices.
const QuotesPage = lazy(() => import('./pages/QuotesPage'));
const BackordersPage = lazy(() => import('./pages/BackordersPage'));
const LoyaltyTiersPage = lazy(() => import('./pages/LoyaltyTiersPage'));
const TerminalPage = lazy(() => import('./pages/TerminalPage'));
const ChannelsPage = lazy(() => import('./pages/ChannelsPage'));
const TipsPage = lazy(() => import('./pages/TipsPage'));
const LaborPage = lazy(() => import('./pages/LaborPage'));
const ServiceOrdersPage = lazy(() => import('./pages/ServiceOrdersPage'));
const ReportBuilderPage = lazy(() => import('./pages/ReportBuilderPage'));
const KioskPage = lazy(() => import('./pages/KioskPage'));
// Payments operations: what a merchant's money actually costs and how it moves —
// processing plans and tickets, stored cards, fee programmes, alternate tenders,
// chargebacks and pre-disputes, payout control, acquirer routing, KYB onboarding,
// the terminal fleet and the channel-partner book.
const ProcessingPage = lazy(() => import('./pages/ProcessingPage'));
const CardVaultPage = lazy(() => import('./pages/CardVaultPage'));
const FeeProgramsPage = lazy(() => import('./pages/FeeProgramsPage'));
const TendersPage = lazy(() => import('./pages/TendersPage'));
const DisputesPage = lazy(() => import('./pages/DisputesPage'));
const PreDisputePage = lazy(() => import('./pages/PreDisputePage'));
const PayoutOpsPage = lazy(() => import('./pages/PayoutOpsPage'));
const AcquirersPage = lazy(() => import('./pages/AcquirersPage'));
const OnboardingPage = lazy(() => import('./pages/OnboardingPage'));
const TerminalFleetPage = lazy(() => import('./pages/TerminalFleetPage'));
const PartnersPage = lazy(() => import('./pages/PartnersPage'));
// The paired kiosk / customer-display surface — no login, token in the URL.
const DevicePage = lazy(() => import('./pages/DevicePage'));

/** Centered spinner shown while a lazy route chunk is being fetched. */
function RouteFallback() {
  return (
    <div className="flex items-center justify-center h-64" role="status" aria-live="polite">
      <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-blue-600" />
      <span className="sr-only">Loading…</span>
    </div>
  );
}

/**
 * Catches a render-time throw in any routed page. Without it, a single bad
 * component unmounts the entire React tree and the app shows a blank white
 * screen (URL still looks healthy, which is the confusing part). Keyed by the
 * route in <App>, so clicking any sidebar link remounts and recovers.
 */
class RouteErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Route crashed:', error, info);
  }
  render() {
    if (this.state.error) {
      return (
        <div className="m-6 rounded-xl border border-rose-200 bg-rose-50 p-6 text-center">
          <h2 className="font-display text-lg font-semibold text-rose-800">This page failed to load</h2>
          <p className="mx-auto mt-1 max-w-md text-sm text-rose-700">
            {this.state.error.message || 'An unexpected error occurred while rendering this screen.'}
          </p>
          <button
            onClick={() => this.setState({ error: null })}
            className="mt-4 rounded-lg bg-rose-600 px-4 py-2 text-sm font-medium text-white hover:bg-rose-700"
          >
            Try again
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

function App() {
  const { isAuthenticated, loadFromStorage, user, organization } = useAuthStore();
  const location = useLocation();

  useEffect(() => {
    loadFromStorage();
  }, [loadFromStorage]);

  // Public guest surfaces (§9 payment-link checkout, §17 scan-to-order, online
  // storefront shop, paired kiosk/display) render regardless of auth state and
  // never mount the authenticated shell — a customer scanning a QR code, browsing
  // the web shop or tapping a self-service kiosk has no account in this system.
  // /platform/* is the operator entrance: it also renders without the tenant
  // Layout, and its own component decides whether to sign out a stale tenant
  // session or bounce a genuine Super Admin forward.
  if (/^\/(pay|order|shop|platform|device)\//.test(location.pathname)) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/pay/:token" element={<PayLinkPage />} />
          <Route path="/r/:token" element={<PublicReceiptPage />} />
          <Route path="/order/:token" element={<GuestOrderPage />} />
          <Route path="/shop/:slug" element={<ShopPage />} />
          <Route path="/shop/:slug/status/:token" element={<ShopPage />} />
          <Route path="/platform/login" element={<PlatformLoginPage />} />
          <Route path="/device/:token" element={<DevicePage />} />
        </Routes>
      </Suspense>
    );
  }

  if (!isAuthenticated) {
    return (
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/legal/:doc" element={<LegalPage />} />
          <Route path="/login" element={<LoginPage />} />
          {/* The Platform Console is operator-only: send a signed-out visitor to
              the operator entrance rather than the merchant sign-in form. */}
          <Route path="/admin" element={<Navigate to="/platform/login" replace />} />
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      </Suspense>
    );
  }

  // A SUPER_ADMIN who is not attached to an organization has no tenant context
  // (the API answers 403 ORG_CONTEXT_REQUIRED everywhere else). Land them on the
  // Platform Console and keep every merchant route out of reach instead of
  // dropping them on a POS screen that can never load.
  const isOperatorWithoutOrg = isAuthenticated && user?.role === 'SUPER_ADMIN' && !organization;

  if (isOperatorWithoutOrg) {
    return (
      <Layout>
        <RouteErrorBoundary key={location.pathname}>
          <Suspense fallback={<RouteFallback />}>
            <Routes>
              <Route path="/admin" element={<AdminPortalPage />} />
              <Route path="/legal/:doc" element={<LegalPage />} />
              <Route path="*" element={<Navigate to="/admin" replace />} />
            </Routes>
          </Suspense>
        </RouteErrorBoundary>
      </Layout>
    );
  }

  return (
    <Layout>
      <RouteErrorBoundary key={location.pathname}>
      <Suspense fallback={<RouteFallback />}>
        <Routes>
          <Route path="/pos" element={<POSPage />} />
          <Route path="/orders" element={<OrdersPage />} />
          <Route path="/quotes" element={<QuotesPage />} />
          <Route path="/backorders" element={<BackordersPage />} />
          <Route path="/inventory" element={<InventoryPage />} />
          <Route path="/customers" element={<CustomersPage />} />
          <Route path="/registers" element={<RegistersPage />} />
          <Route path="/restaurant" element={<RestaurantPage />} />
          <Route path="/restaurant-ops" element={<RestaurantOpsPage />} />
          <Route path="/employees" element={<EmployeesPage />} />
          <Route path="/labor" element={<LaborPage />} />
          <Route path="/tips" element={<TipsPage />} />
          <Route path="/service" element={<ServiceOrdersPage />} />
          <Route path="/suppliers" element={<SuppliersPage />} />
          <Route path="/purchasing" element={<PurchasingPage />} />
          <Route path="/storefront" element={<StorefrontPage />} />
          <Route path="/labels" element={<LabelsPage />} />
          <Route path="/delivery" element={<DeliveryPage />} />
          <Route path="/loyalty" element={<LoyaltyPage />} />
          <Route path="/loyalty-tiers" element={<LoyaltyTiersPage />} />
          <Route path="/accounting" element={<AccountingPage />} />
          <Route path="/webhooks" element={<WebhooksPage />} />
          <Route path="/ai" element={<AIInsightsPage />} />
          <Route path="/analytics" element={<AIAnalyticsPage />} />
          <Route path="/payments" element={<PaymentsPage />} />
          <Route path="/terminal" element={<TerminalPage />} />
          <Route path="/payment-links" element={<PaymentLinksPage />} />
          <Route path="/fraud" element={<FraudPage />} />
          <Route path="/media" element={<MediaPage />} />
          <Route path="/marketing" element={<MarketingPage />} />
          <Route path="/copilot" element={<CopilotPage />} />
          <Route path="/transfers" element={<TransfersPage />} />
          <Route path="/devices" element={<DevicesPage />} />
          <Route path="/kiosks" element={<KioskPage />} />
          <Route path="/hardware" element={<HardwarePage />} />
          <Route path="/permissions" element={<PermissionsPage />} />
          <Route path="/retail" element={<RetailPage />} />
          <Route path="/commerce" element={<CommercePage />} />
          <Route path="/channels" element={<ChannelsPage />} />
          <Route path="/catalog" element={<CatalogPage />} />
          <Route path="/sync" element={<SyncPage />} />
          <Route path="/enterprise" element={<EnterprisePage />} />
          <Route path="/developer" element={<DeveloperPage />} />
          <Route path="/system" element={<SystemPage />} />
          <Route path="/reports" element={<ReportsPage />} />
          <Route path="/report-builder" element={<ReportBuilderPage />} />
          <Route path="/notifications" element={<NotificationsPage />} />
          <Route path="/audit" element={<AuditLogPage />} />
          <Route path="/receipt/:orderId" element={<ReceiptPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/compliance" element={<CompliancePage />} />
          <Route path="/fiscalization" element={<FiscalizationPage />} />
          <Route path="/rails" element={<RailsPage />} />
          <Route path="/agent-ops" element={<AgentOpsPage />} />
          <Route path="/verticals" element={<VerticalsPage />} />
          <Route path="/finance" element={<FinancePage />} />
          <Route path="/agents" element={<AgentStorefrontPage />} />
          <Route path="/mesh" element={<MeshPage />} />
          <Route path="/franchise" element={<FranchisePage />} />
          <Route path="/apps" element={<AppsPage />} />
          <Route path="/benchmark" element={<BenchmarkPage />} />
          <Route path="/fx" element={<FxPage />} />
          <Route path="/subscriptions" element={<SubscriptionsPage />} />
          <Route path="/pricing" element={<PricingPage />} />
          <Route path="/processing" element={<ProcessingPage />} />
          <Route path="/card-vault" element={<CardVaultPage />} />
          <Route path="/fee-programs" element={<FeeProgramsPage />} />
          <Route path="/tenders" element={<TendersPage />} />
          <Route path="/disputes" element={<DisputesPage />} />
          <Route path="/pre-disputes" element={<PreDisputePage />} />
          <Route path="/payout-ops" element={<PayoutOpsPage />} />
          <Route path="/acquirers" element={<AcquirersPage />} />
          <Route path="/onboarding" element={<OnboardingPage />} />
          <Route path="/fleet" element={<TerminalFleetPage />} />
          <Route path="/partners" element={<PartnersPage />} />
          <Route path="/admin" element={<AdminPortalPage />} />
          <Route path="/legal/:doc" element={<LegalPage />} />
          <Route path="*" element={<Navigate to="/pos" replace />} />
        </Routes>
      </Suspense>
      </RouteErrorBoundary>
    </Layout>
  );
}

export default App;
