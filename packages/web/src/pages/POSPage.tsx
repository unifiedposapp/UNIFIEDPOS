import { useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { api } from '../api/client';
import { useCartStore } from '../stores/cartStore';
import { useAuthStore } from '../stores/authStore';
import { attachBarcodeScanner } from '../services/hardware';
import { posOffline } from '../services/posOffline';
import RegisterLockScreen from '../components/RegisterLockScreen';
import { useRegisterLock } from '../hooks/useRegisterLock';
import { 
  Search, Plus, Minus, Trash2, CreditCard, Banknote, Smartphone, 
  User, Pause, ShoppingCart, Percent, Clock,
  MapPin, Monitor, UserCircle, CheckCircle, Lock, KeyRound,
  Wallet, Zap, QrCode, Landmark, BadgeDollarSign, Bitcoin, Gift,
  Receipt, FileText, ChevronDown, ChevronUp, Archive,
  Scale, WifiOff, RefreshCw, ShieldCheck, X
} from 'lucide-react';
import clsx from 'clsx';
import {
  PAYMENT_METHODS,
  availableMethods,
  groupByCategory,
  QUICK_METHOD_IDS,
  type PaymentMethodCategory,
} from '../data/paymentMethods';

// Category → representative icon for the checkout payment picker.
const CATEGORY_ICON: Record<PaymentMethodCategory, any> = {
  CARD: CreditCard,
  DIGITAL_WALLET: Wallet,
  REAL_TIME: Zap,
  QR: QrCode,
  BANK_TRANSFER: Landmark,
  BNPL: BadgeDollarSign,
  MOBILE_MONEY: Smartphone,
  VOUCHER: Receipt,
  CRYPTO: Bitcoin,
  CASH: Banknote,
  STORE_VALUE: Gift,
  OFFLINE: FileText,
};

export default function POSPage() {
  const [products, setProducts] = useState<any[]>([]);
  const [categories, setCategories] = useState<any[]>([]);
  const [search, setSearch] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('');
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [settings, setSettings] = useState<any>(null);
  const [customers, setCustomers] = useState<any[]>([]);
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('');
  const [currentTime, setCurrentTime] = useState(new Date());
  const [heldOrders, setHeldOrders] = useState<any[]>([]);
  const [couponCode, setCouponCode] = useState('');
  const [couponApplied, setCouponApplied] = useState<any>(null);
  const [couponError, setCouponError] = useState('');
  const [showAllMethods, setShowAllMethods] = useState(false);
  const [methodSearch, setMethodSearch] = useState('');
  // Stored-value redemption step (gift card / store credit need extra input).
  const [pendingMethod, setPendingMethod] = useState<string | null>(null);
  const [giftCardNumber, setGiftCardNumber] = useState('');
  const [giftCardInfo, setGiftCardInfo] = useState<any>(null);
  const [giftCardError, setGiftCardError] = useState('');
  const [lookingUpCard, setLookingUpCard] = useState(false);
  const [storeCreditTotal, setStoreCreditTotal] = useState<number | null>(null);
  const [loadingCredit, setLoadingCredit] = useState(false);

  // ── Offline selling (§26) ──
  // A queue that only exists in memory is not offline-first: these counts are
  // read back from localStorage so a reload shows the same un-synced sales.
  const [offlineCount, setOfflineCount] = useState(0);
  const [offlineError, setOfflineError] = useState('');
  const [flushing, setFlushing] = useState(false);
  const [onLine, setOnLine] = useState<boolean>(typeof navigator === 'undefined' ? true : navigator.onLine);

  // ── Weighed / PLU entry (§6) ──
  const [scaleOpen, setScaleOpen] = useState(false);
  const [scaleCode, setScaleCode] = useState('');
  const [scaleBusy, setScaleBusy] = useState(false);
  const [scaleError, setScaleError] = useState('');
  /** A PLU lookup that needs a decimal amount before it can be added. */
  const [weightProduct, setWeightProduct] = useState<any>(null);
  const [weightInput, setWeightInput] = useState('');

  // ── Age verification (§6) ──
  // `pending` holds the exact order body that was refused, so clearing the gate
  // replays the same sale rather than a re-derived (and possibly different) one.
  const [agePrompt, setAgePrompt] = useState<{ pending: any; minAge: number; items: any[] } | null>(null);
  const [ageForm, setAgeForm] = useState({ birthDate: '', documentType: 'DRIVING_LICENCE', documentLast4: '', override: false });
  const [ageError, setAgeError] = useState('');
  const [ageBusy, setAgeBusy] = useState(false);

  // ── Customer-facing display (§17) ──
  // The pairing token is a device secret; it lives on this till, not in the app.
  const [displayToken, setDisplayToken] = useState(() => localStorage.getItem('pos_display_token') || '');
  const lastPushRef = useRef<string>('');

  const { items, addItem, removeItem, updateQuantity, clearCart, getSubtotal, setCustomer, discount, discountType, setDiscount, restoreCart } = useCartStore();
  const { user, organization, logout } = useAuthStore();
  const navigate = useNavigate();
  const location = useLocation();

  // Drawer ownership for this workstation (§7 / §37): which register is open, the
  // cashier's individual-PIN state, and the idle auto-lock. The screen is covered
  // by RegisterLockScreen while locked, and every sale on a locked drawer is
  // refused server-side, so this is display + ergonomics, not the enforcement.
  const registerLock = useRegisterLock();
  const signOut = () => {
    logout();
    navigate('/');
  };

  useEffect(() => {
    loadData();
    const timer = setInterval(() => setCurrentTime(new Date()), 1000);
    return () => clearInterval(timer);
  }, []);

  // Offline queue: show what is still on the till, then try to drain it as soon
  // as the browser has a session and a network.
  useEffect(() => {
    setOfflineCount(posOffline.count());
    void flushOffline(true);
    const goOnline = () => { setOnLine(true); void flushOffline(true); };
    const goOffline = () => setOnLine(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Barcode scanner (keyboard-wedge): a scan drops the code into product search.
  useEffect(() => attachBarcodeScanner((code) => setSearch(code)), []);
  useEffect(() => {
    loadData();
  }, [search, selectedCategory]);

  // A suspended cart recalled from the Back Office lands here with its basket
  // in router state. Restore it once, then clear the state so a refresh does
  // not resurrect a cart that has already been recalled.
  useEffect(() => {
    const parked = (location.state as any)?.suspendedCart;
    if (!parked) return;
    const raw = Array.isArray(parked.items)
      ? parked.items
      : Array.isArray(parked.items?.items)
        ? parked.items.items
        : [];
    restoreCart(raw, parked.customerId ?? parked.items?.customerId);
    navigate('/pos', { replace: true, state: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function loadData() {
    try {
      const params: Record<string, string> = {};
      if (search) params.search = search;
      if (selectedCategory) params.categoryId = selectedCategory;
      // Automatic availability sync: the register grid shows only sellable stock.
      params.availableOnly = 'true';

      const [prodRes, catRes, setRes, custRes, heldRes] = await Promise.all([
        api.getProducts(params),
        api.getCategories(),
        api.getSettings(),
        api.getCustomers({ pageSize: '100' }),
        api.getOrders({ status: 'HELD' }),
      ]);

      setProducts(prodRes.data.items || []);
      setCategories(catRes.data || []);
      setSettings(setRes.data);
      setCustomers(custRes.data.items || []);
      setHeldOrders(heldRes.data || []);
    } catch (err) {
      console.error('Failed to load data:', err);
    }
  }

  const taxRate = organization?.taxRate || settings?.taxRate || 0;
  const subtotal = getSubtotal();
  const discountAmount = discountType === 'PERCENTAGE' 
    ? subtotal * (discount / 100)
    : discount;
  const taxableAmount = subtotal - discountAmount;
  const tax = taxableAmount * (taxRate / 100);
  const total = taxableAmount + tax;

  // Region-aware payment catalog: in-store methods for the business's market, or
  // the entire worldwide in-store catalog when no country is configured so that
  // no payment type is ever missing from the picker.
  const country = settings?.countryCode || (organization as any)?.countryCode || '';
  const inStoreMethods = country
    ? availableMethods('IN_STORE', country)
    : PAYMENT_METHODS.filter((m) => m.channels.includes('IN_STORE'));
  const quickMethods = inStoreMethods.filter((m) => QUICK_METHOD_IDS.includes(m.id));
  const methodSearchLc = methodSearch.trim().toLowerCase();
  const methodGroups = groupByCategory(
    methodSearchLc
      ? inStoreMethods.filter(
          (m) => m.name.toLowerCase().includes(methodSearchLc) || m.id.toLowerCase().includes(methodSearchLc),
        )
      : inStoreMethods,
  );

  /**
   * The exact POST /orders body for the current basket.
   *
   * Built once and reused: a sale refused by the age gate must be replayed
   * byte-for-byte after the ID check, and a sale queued offline must survive a
   * reload. `uom`/`weighed` travel with every line so the server validates a
   * 0.375 kg line as a weight instead of rounding it away.
   */
  function buildOrderPayload(paymentMethod: string, giftCard?: string) {
    return {
      items: items.map((i) => ({
        productId: i.productId,
        variantId: i.variantId,
        quantity: i.quantity,
        unitPrice: i.price,
        discountAmt: i.discount,
        notes: i.notes,
        uom: i.uom,
        weighed: i.weighed,
      })),
      customerId: selectedCustomerId || undefined,
      paymentMethod,
      amountPaid: Number(total.toFixed(2)),
      giftCardNumber: giftCard || undefined,
      couponCode: couponApplied?.code || undefined,
      discount: discount || undefined,
      discountType: discount ? discountType : undefined,
    };
  }

  /** Clear every piece of basket state once a sale is committed or queued. */
  function finishSale() {
    clearCart();
    setCheckoutOpen(false);
    setSelectedCustomerId('');
    setCouponCode('');
    setCouponApplied(null);
    setCouponError('');
    setShowAllMethods(false);
    setMethodSearch('');
    resetStoredValueStep();
    loadData();
  }

  /**
   * Replay the offline queue.
   *
   * Sequential and stoppable: the service keeps a sale when the failure was a
   * transport problem or an expired session, and parks it for a human when the
   * server actually rejected it. Nothing here retries forever behind the
   * cashier's back.
   */
  async function flushOffline(silent = false) {
    if (flushing || posOffline.count() === 0) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      if (!silent) setOfflineError('This till is offline. Queued sales sync when the network returns.');
      return;
    }
    setFlushing(true);
    setOfflineError('');
    try {
      const result = await posOffline.flush();
      setOfflineCount(result.remaining);
      if (result.rejected > 0) {
        const last = posOffline.rejected().slice(-1)[0];
        setOfflineError(
          `${result.rejected} queued sale(s) were refused by the server and need a manager — ${last?.reason ?? 'no reason given'}`,
        );
      } else if (result.accepted > 0) {
        await loadData();
      }
    } catch (err: any) {
      setOfflineError(err?.message || 'Could not reach the server.');
    } finally {
      setFlushing(false);
    }
  }

  async function handleCheckout(paymentMethod: string, giftCard?: string) {
    if (items.length === 0) return;
    setProcessing(true);

    const pending = buildOrderPayload(paymentMethod, giftCard);

    try {
      await api.createOrder(pending);
      finishSale();
    } catch (err: any) {
      console.error('Checkout failed:', err);
      // A locked drawer is not an error to shout about: the overlay is the fix, so
      // just re-read the session state and let it cover the screen.
      if (err?.code === 'REGISTER_LOCKED' || err?.status === 423) {
        await registerLock.refresh();
        return;
      }

      // Something in the basket is age-restricted. Hold the exact sale and ask
      // for ID; the retry reuses `pending` so the basket cannot drift while the
      // cashier is reading a document.
      if (err?.code === 'AGE_VERIFICATION_REQUIRED') {
        const detail = err?.body ?? {};
        setAgePrompt({
          pending,
          minAge: Number(detail.minAge ?? 18),
          items: Array.isArray(detail.items) ? detail.items : [],
        });
        setAgeForm({ birthDate: '', documentType: 'DRIVING_LICENCE', documentLast4: '', override: false });
        setAgeError('');
        setCheckoutOpen(false);
        return;
      }

      // No HTTP status at all means the request never reached the server. That is
      // the only case where queuing is unambiguous: the sale is written locally
      // and replayed under the same Idempotency-Key, so it cannot double-charge.
      if (!err?.status) {
        const queued = posOffline.enqueue(pending);
        setOfflineCount(posOffline.count());
        finishSale();
        alert(
          `Network unavailable — sale ${queued.clientOrderId.slice(0, 8)} is saved on this till and will sync automatically.`,
        );
        return;
      }

      const msg = err?.message || 'Checkout failed. Please try again.';
      // Surface backend stored-value errors inside the redemption step when open.
      if (pendingMethod === 'GIFT_CARD') setGiftCardError(msg);
      else alert(msg);
    } finally {
      setProcessing(false);
    }
  }

  /**
   * Record the ID check and replay the held sale.
   *
   * The verification is created first so the order can reference a real audit
   * row; a failed check returns 422 and leaves the basket untouched.
   */
  async function confirmAgeGate() {
    if (!agePrompt) return;
    setAgeBusy(true);
    setAgeError('');
    try {
      const restricted = agePrompt.items.length
        ? agePrompt.items
        : items
            .filter((i) => i.ageRestricted)
            .map((i) => ({ productId: i.productId, name: i.name, ageRestricted: true, minAge: i.minAge ?? null }));

      const verification = await api.createAgeVerification({
        method: ageForm.override ? 'SUPERVISOR_OVERRIDE' : 'ID_SCAN',
        birthDate: ageForm.birthDate || null,
        documentType: ageForm.documentType as any,
        documentLast4: ageForm.documentLast4 || null,
        customerId: selectedCustomerId || null,
        items: restricted,
      });

      await api.createOrder({ ...agePrompt.pending, ageVerificationId: verification.data.ageVerificationId });
      setAgePrompt(null);
      finishSale();
    } catch (err: any) {
      setAgeError(err?.message || 'Verification failed');
    } finally {
      setAgeBusy(false);
    }
  }

  /**
   * Put a resolved scan/PLU into the basket, asking for an amount only when the
   * item is sold by weight or by another divisible unit.
   */
  function addScannedProduct(product: any, quantity?: number) {
    const weighed = Boolean(product.isWeighed ?? product.weighed);
    if (weighed && (quantity === undefined || Number.isNaN(Number(quantity)))) {
      setWeightProduct(product);
      setWeightInput('');
      return;
    }
    addItem(
      {
        id: product.id,
        name: product.name,
        price: Number(product.price),
        unitOfMeasure: product.unitOfMeasure ?? product.uom,
        isWeighed: weighed,
        ageRestricted: Boolean(product.ageRestricted),
        minAge: product.minAge ?? null,
      },
      quantity,
    );
  }

  /**
   * Resolve whatever the keypad or scanner produced.
   *
   * A scale label (EAN-13 beginning with 2) carries the weight or the price, and
   * the server decodes it against the PLU, so it can be added straight away. A
   * bare PLU falls back to a catalogue lookup and then asks for the amount.
   */
  async function handleScaleSubmit() {
    const code = scaleCode.replace(/\s/g, '');
    if (!code) return;
    setScaleBusy(true);
    setScaleError('');
    try {
      if (code.length >= 8 && /^\d+$/.test(code)) {
        try {
          const scan = await api.scanCode(code, 'WEIGHT');
          if (scan?.source === 'SCALE' || scan?.data?.scan) {
            setScaleOpen(false);
            setScaleCode('');
            addScannedProduct(scan.data, Number(scan.data.quantity));
            return;
          }
        } catch {
          /* not a scale label — fall through to the PLU lookup */
        }
      }

      const lookup = await api.lookupPlu(code);
      if (lookup?.data?.inStock === false) {
        setScaleError('That item is out of stock');
        return;
      }
      setScaleOpen(false);
      setScaleCode('');
      addScannedProduct(lookup.data);
    } catch (err: any) {
      setScaleError(err?.message || 'No product matches that code');
    } finally {
      setScaleBusy(false);
    }
  }

  function confirmWeight() {
    if (!weightProduct) return;
    const amount = Number(weightInput);
    if (!amount || amount <= 0) return;
    addItem(
      {
        id: weightProduct.id,
        name: weightProduct.name,
        price: Number(weightProduct.price),
        unitOfMeasure: weightProduct.unitOfMeasure ?? weightProduct.uom,
        isWeighed: true,
        ageRestricted: Boolean(weightProduct.ageRestricted),
        minAge: weightProduct.minAge ?? null,
      },
      amount,
    );
    setWeightProduct(null);
    setWeightInput('');
  }

  /**
   * Mirror the basket onto a paired customer display. Best-effort by design: a
   * pole display that is unplugged must never be able to stop a sale.
   */
  async function pushToDisplay() {
    if (!displayToken) return;
    const signature = JSON.stringify({ items: items.map((i) => [i.productId, i.quantity]), total: total.toFixed(2) });
    if (signature === lastPushRef.current) return;
    try {
      await api.kioskPushCart(displayToken, {
        lines: items.map((i) => ({
          productName: i.name,
          quantity: i.quantity,
          unitPrice: i.price,
          totalAmount: Number((i.price * i.quantity).toFixed(2)),
        })),
        subtotal: Number(subtotal.toFixed(2)),
        discount: Number(discountAmount.toFixed(2)),
        tax: Number(tax.toFixed(2)),
        total: Number(total.toFixed(2)),
        customerName: customers.find((c: any) => c.id === selectedCustomerId)?.name ?? null,
      });
      lastPushRef.current = signature;
    } catch {
      /* a display is a courtesy, never a dependency */
    }
  }

  // Keep a paired customer display in step with the basket (§17).
  useEffect(() => {
    void pushToDisplay();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, total, displayToken]);


  function resetStoredValueStep() {
    setPendingMethod(null);
    setGiftCardNumber('');
    setGiftCardInfo(null);
    setGiftCardError('');
    setStoreCreditTotal(null);
  }

  // Stored-value tenders need an extra input step before the charge is captured.
  function selectPaymentMethod(methodId: string) {
    if (methodId === 'GIFT_CARD') {
      setPendingMethod('GIFT_CARD');
      setGiftCardNumber('');
      setGiftCardInfo(null);
      setGiftCardError('');
      return;
    }
    if (methodId === 'STORE_CREDIT') {
      setPendingMethod('STORE_CREDIT');
      setGiftCardError('');
      if (selectedCustomerId) loadStoreCreditTotal(selectedCustomerId);
      else setStoreCreditTotal(null);
      return;
    }
    handleCheckout(methodId);
  }

  async function handleLookupGiftCard() {
    const num = giftCardNumber.trim();
    if (!num) {
      setGiftCardError('Enter the gift card number');
      setGiftCardInfo(null);
      return;
    }
    setLookingUpCard(true);
    setGiftCardError('');
    try {
      const res = await api.lookupGiftCard(num);
      setGiftCardInfo(res.data);
      if (!res.data.redeemable) {
        setGiftCardError(res.data.status === 'EXPIRED' ? 'This gift card has expired' : 'This gift card is not redeemable');
      }
    } catch (err: any) {
      setGiftCardInfo(null);
      setGiftCardError(err?.message || 'Gift card not found');
    } finally {
      setLookingUpCard(false);
    }
  }

  async function loadStoreCreditTotal(customerId: string) {
    if (!customerId) {
      setStoreCreditTotal(null);
      return;
    }
    setLoadingCredit(true);
    try {
      const res = await api.getStoreCredits({ customerId, status: 'ACTIVE' });
      let sum = 0;
      for (const c of res.data || []) sum += Number(c.balance);
      setStoreCreditTotal(sum);
    } catch (err) {
      console.error('Failed to load store credit:', err);
      setStoreCreditTotal(0);
    } finally {
      setLoadingCredit(false);
    }
  }

  async function handleHoldOrder() {
    if (items.length === 0) return;
    
    try {
      await api.createOrder({
        items: items.map((i) => ({
          productId: i.productId,
          variantId: i.variantId,
          quantity: i.quantity,
          unitPrice: i.price,
          discountAmt: i.discount,
          notes: i.notes,
        })),
        customerId: selectedCustomerId || undefined,
        status: 'HELD',
        discount: discount || undefined,
        discountType: discount ? discountType : undefined,
      });

      clearCart();
      setSelectedCustomerId('');
      loadData();
      alert('Order held successfully');
    } catch (err) {
      console.error('Failed to hold order:', err);
      alert('Failed to hold order');
    }
  }

  /** Park the current basket for later recall without turning it into an order. */
  async function handleParkCart() {
    if (items.length === 0) return;
    const suggested = customers.find((c: any) => c.id === selectedCustomerId)?.name || '';
    const reference = window.prompt('Reference for this cart (customer name or order number):', suggested);
    if (reference === null) return;
    if (!reference.trim()) {
      alert('Enter a reference so the cart can be found later.');
      return;
    }
    try {
      await api.saveSuspendedCart({ reference: reference.trim(), items, totalAmount: total });
      clearCart();
      setSelectedCustomerId('');
      await loadData();
    } catch (err: any) {
      alert(err?.message || 'Failed to park the cart.');
    }
  }

  async function handleRecallOrder(orderId: string) {
    try {
      const orderRes = await api.getOrder(orderId);
      const order = orderRes.data;
      
      clearCart();
      order.items.forEach((item: any) => {
        addItem({
          id: item.productId,
          name: item.productName,
          price: Number(item.unitPrice),
        });
        // Update quantity
        for (let i = 1; i < item.quantity; i++) {
          addItem({
            id: item.productId,
            name: item.productName,
            price: Number(item.unitPrice),
          });
        }
      });
      
      if (order.customerId) {
        setSelectedCustomerId(order.customerId);
        setCustomer(order.customerId);
      }
      
      await api.updateOrderStatus(orderId, 'DRAFT');
      loadData();
    } catch (err) {
      console.error('Failed to recall order:', err);
      alert('Failed to recall order');
    }
  }

  function handleCustomerChange(customerId: string) {
    setSelectedCustomerId(customerId);
    setCustomer(customerId || undefined);
    // Keep an open store-credit step in sync with the newly selected customer.
    if (pendingMethod === 'STORE_CREDIT') {
      if (customerId) loadStoreCreditTotal(customerId);
      else setStoreCreditTotal(null);
    }
  }

  function handleApplyDiscount() {
    const discountStr = prompt('Enter discount amount or percentage (e.g., 10 or 10%):');
    if (!discountStr) return;
    
    const isPercentage = discountStr.includes('%');
    const value = parseFloat(discountStr.replace('%', ''));
    
    if (isNaN(value)) {
      alert('Invalid discount value');
      return;
    }
    
    setDiscount(value, isPercentage ? 'PERCENTAGE' : 'FIXED');
  }

  async function handleApplyCoupon() {
    if (!couponCode.trim()) return;
    setCouponError('');
    try {
      const res = await api.validateCoupon(couponCode);
      if (res.data.valid) {
        setCouponApplied(res.data.coupon);
        if (res.data.coupon.type === 'PERCENTAGE') {
          setDiscount(res.data.coupon.value, 'PERCENTAGE');
        } else {
          setDiscount(res.data.coupon.value, 'FIXED');
        }
        setCouponError('');
      } else {
        setCouponError(res.data.reason || 'Invalid coupon');
        setCouponApplied(null);
      }
    } catch (e: any) {
      setCouponError(e.message || 'Failed to validate coupon');
      setCouponApplied(null);
    }
  }

  return (
    <div className="flex flex-col h-full">
      {/* Header Bar - §7.1 */}
      <div className="bg-white border-b border-gray-200 px-6 py-3">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-6">
            <div className="flex items-center gap-2">
              <MapPin size={18} className="text-gray-500" />
              <span className="font-medium">{organization?.name || 'Main Location'}</span>
            </div>
            <div className="flex items-center gap-2">
              <Monitor size={18} className={registerLock.session ? 'text-gray-500' : 'text-red-400'} />
              {/* The real register name, not a placeholder — cashiers must be able to
                  tell at a glance whose drawer they are standing at. */}
              <span className="font-medium">{registerLock.registerName || 'No register open'}</span>
            </div>
            <div className="flex items-center gap-2">
              <UserCircle size={18} className="text-gray-500" />
              <span className="font-medium">{user?.name || 'Cashier'}</span>
            </div>
          </div>
          <div className="flex items-center gap-4">
            {/* Individual PIN (§37): without one the cashier cannot lock their own
                drawer, so nudge them to the Registers page once per session. */}
            {!registerLock.loading && !registerLock.pinConfigured && (
              <button
                onClick={() => navigate('/registers')}
                className="flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-sm font-medium text-amber-800 hover:bg-amber-100"
              >
                <KeyRound size={16} />
                Set your register PIN
              </button>
            )}
            {registerLock.pinConfigured && (
              <button
                onClick={() => void registerLock.lock('MANUAL')}
                disabled={!registerLock.session || registerLock.locked}
                title={
                  registerLock.session
                    ? `Locks this drawer · auto-locks after ${registerLock.idleLockMinutes} min idle`
                    : 'Open a register to lock it'
                }
                className="flex items-center gap-1.5 rounded-lg border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-40"
              >
                <Lock size={16} />
                Lock register
              </button>
            )}
            {/* Customer-facing display (§17): the token is pasted once per till. */}
            <button
              onClick={() => {
                const next = window.prompt(
                  'Paste the customer-display token from Kiosk & Displays (leave blank to unlink this till):',
                  displayToken,
                );
                if (next === null) return;
                const token = next.trim();
                if (token) localStorage.setItem('pos_display_token', token);
                else localStorage.removeItem('pos_display_token');
                setDisplayToken(token);
              }}
              title={displayToken ? 'This till mirrors its basket to a display' : 'Link a customer display to this till'}
              className={clsx(
                'flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-sm font-medium',
                displayToken
                  ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                  : 'border-gray-300 text-gray-700 hover:bg-gray-50',
              )}
            >
              <Monitor size={16} />
              {displayToken ? 'Display linked' : 'Link display'}
            </button>
            {/* A till that cannot take money offline is not a till. The badge
                says plainly whether sales are reaching the server, and how many
                are still parked on this device when they are not. */}
            {offlineCount > 0 && (
              <button
                onClick={() => void flushOffline()}
                disabled={flushing}
                title={
                  offlineError ||
                  'Sales queued on this till are retried automatically. Click to retry now.'
                }
                className="flex items-center gap-1.5 rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-sm font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50"
              >
                <WifiOff size={16} />
                {flushing ? 'Syncing…' : `${offlineCount} queued`}
                <RefreshCw size={14} className={flushing ? 'animate-spin' : ''} />
              </button>
            )}
            <div className={clsx('flex items-center gap-2', onLine ? 'text-green-600' : 'text-amber-600')}>
              {onLine ? <CheckCircle size={18} /> : <WifiOff size={18} />}
              <span className="font-medium">{onLine ? 'Online' : 'Offline'}</span>
            </div>
            <div className="flex items-center gap-2 text-gray-600">
              <Clock size={18} />
              <span className="font-mono">{currentTime.toLocaleTimeString()}</span>
            </div>
          </div>
        </div>
      </div>

      <div className="flex gap-6 flex-1 overflow-hidden p-6">
        {/* Product Grid */}
        <div className="flex-1 flex flex-col min-w-0">
          <div className="flex items-center gap-4 mb-4">
            <div className="relative flex-1">
              <Search size={20} className="absolute left-3 top-1/2 transform -translate-y-1/2 text-gray-400" />
              <input
                type="text"
                placeholder="Search products..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="w-full pl-10 pr-4 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
              />
            </div>
            {/* Deli / bulk keypad: a PLU or a scale label (§6). */}
            <button
              onClick={() => { setScaleOpen(true); setScaleCode(''); setScaleError(''); }}
              className="flex items-center gap-2 rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50"
              title="Enter a PLU or scan a scale label"
            >
              <Scale size={18} />
              Scale / PLU
            </button>
          </div>

          {/* Categories */}
          <div className="flex gap-2 mb-4 overflow-x-auto pb-2">
            <button
              onClick={() => setSelectedCategory('')}
              className={clsx(
                'px-4 py-2 rounded-lg whitespace-nowrap transition-colors',
                !selectedCategory ? 'bg-blue-600 text-white' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
              )}
            >
              All
            </button>
            {categories.map((cat) => (
              <button
                key={cat.id}
                onClick={() => setSelectedCategory(cat.id)}
                className={clsx(
                  'px-4 py-2 rounded-lg whitespace-nowrap transition-colors',
                  selectedCategory === cat.id ? 'bg-blue-600 text-white' : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
                )}
              >
                {cat.name}
              </button>
            ))}
          </div>

          {/* Products */}
          <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-4 overflow-y-auto flex-1">
            {products.map((product) => (
              <button
                key={product.id}
                onClick={() => {
                  // A weighed item cannot be "added once": the price is unknown
                  // until the amount is. Ask for it instead of guessing 1.
                  if (product.isWeighed) {
                    setWeightProduct(product);
                    setWeightInput('');
                    return;
                  }
                  addItem({
                    id: product.id,
                    name: product.name,
                    price: Number(product.price),
                    unitOfMeasure: product.unitOfMeasure,
                    isWeighed: false,
                    ageRestricted: Boolean(product.ageRestricted),
                    minAge: product.minAge ?? null,
                  });
                }}
                className="bg-white rounded-lg shadow hover:shadow-md transition-shadow p-4 text-start"
              >
                <h3 className="font-semibold text-sm mb-1">{product.name}</h3>
                <p className="text-xs text-gray-500 mb-2">{product.sku}</p>
                <p className="text-lg font-bold text-blue-600">
                  ${Number(product.price).toFixed(2)}
                  {product.isWeighed && (
                    <span className="text-xs font-normal text-gray-500"> / {String(product.unitOfMeasure || 'KG').toLowerCase()}</span>
                  )}
                </p>
                {product.ageRestricted && (
                  <span className="mt-1 inline-flex items-center gap-1 rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-medium text-rose-700">
                    <ShieldCheck size={10} /> {product.minAge ?? 18}+
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>

        {/* Cart */}
        <div className="w-96 bg-white rounded-lg shadow-lg flex flex-col">
          <div className="p-4 border-b border-gray-200">
            <h2 className="text-lg font-bold flex items-center gap-2">
              <ShoppingCart size={20} />
              Current Order
            </h2>
          </div>

          {/* Cart Items */}
          <div className="flex-1 overflow-y-auto p-4">
            {items.length === 0 ? (
              <div className="text-center text-gray-500 py-12">
                <ShoppingCart size={48} className="mx-auto mb-4 opacity-20" />
                <p>Cart is empty</p>
              </div>
            ) : (
              <div className="space-y-3">
                {items.map((item) => {
                  // Whole units step by 1; a weighed line steps by 100 g so the
                  // cashier can trim an over-pour without re-keying the item.
                  const step = item.weighed ? 0.1 : 1;
                  const decimals = item.weighed ? 3 : 0;
                  return (
                    <div key={item.productId} className="flex items-center gap-3">
                      <div className="flex-1 min-w-0">
                        <p className="font-medium text-sm truncate">
                          {item.name}
                          {item.ageRestricted && (
                            <span className="ms-1 rounded bg-rose-100 px-1 py-0.5 text-[10px] font-medium text-rose-700">
                              {item.minAge ?? 18}+
                            </span>
                          )}
                        </p>
                        <p className="text-xs text-gray-500">
                          ${item.price.toFixed(2)} / {String(item.uom || 'EACH').toLowerCase()}
                        </p>
                      </div>
                      <div className="flex items-center gap-2">
                        <button
                          onClick={() => updateQuantity(item.productId, Math.round((item.quantity - step) * 1000) / 1000)}
                          className="p-1 hover:bg-gray-100 rounded"
                        >
                          <Minus size={16} />
                        </button>
                        <span className="w-14 text-center font-medium tabular-nums">
                          {item.quantity.toFixed(decimals)}
                        </span>
                        <button
                          onClick={() => updateQuantity(item.productId, Math.round((item.quantity + step) * 1000) / 1000)}
                          className="p-1 hover:bg-gray-100 rounded"
                        >
                          <Plus size={16} />
                        </button>
                        <button
                          onClick={() => removeItem(item.productId)}
                          className="p-1 text-red-600 hover:bg-red-50 rounded ml-2"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Totals */}
          <div className="border-t border-gray-200 p-4 space-y-2">
            <div className="flex justify-between text-sm">
              <span className="text-gray-600">Subtotal:</span>
              <span className="font-medium">${subtotal.toFixed(2)}</span>
            </div>
            {discountAmount > 0 && (
              <div className="flex justify-between text-sm text-red-600">
                <span>Discount:</span>
                <span>-${discountAmount.toFixed(2)}</span>
              </div>
            )}
            <div className="flex justify-between text-sm">
              <span className="text-gray-600">Tax ({taxRate}%):</span>
              <span className="font-medium">${tax.toFixed(2)}</span>
            </div>
            <div className="flex justify-between text-lg font-bold pt-2 border-t border-gray-200">
              <span>Total:</span>
              <span className="text-blue-600">${total.toFixed(2)}</span>
            </div>
          </div>

          {/* Action Bar - §7.1 */}
          <div className="border-t border-gray-200 p-4">
            <div className="grid grid-cols-5 gap-2 mb-3">
              <button
                onClick={handleHoldOrder}
                disabled={items.length === 0}
                className="flex flex-col items-center gap-1 p-2 bg-yellow-100 text-yellow-700 rounded hover:bg-yellow-200 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Pause size={18} />
                <span className="text-xs">Hold</span>
              </button>
              <button
                onClick={() => {
                  const custInput = document.getElementById('customer-select');
                  if (custInput) custInput.focus();
                }}
                className="flex flex-col items-center gap-1 p-2 bg-blue-100 text-blue-700 rounded hover:bg-blue-200"
              >
                <User size={18} />
                <span className="text-xs">Customer</span>
              </button>
              <button
                onClick={handleApplyDiscount}
                disabled={items.length === 0}
                className="flex flex-col items-center gap-1 p-2 bg-purple-100 text-purple-700 rounded hover:bg-purple-200 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Percent size={18} />
                <span className="text-xs">Discount</span>
              </button>
              <button
                onClick={handleParkCart}
                disabled={items.length === 0}
                className="flex flex-col items-center gap-1 p-2 bg-gray-100 text-gray-700 rounded hover:bg-gray-200 disabled:opacity-50 disabled:cursor-not-allowed"
                title="Park this basket for later recall"
              >
                <Archive size={18} />
                <span className="text-xs">Park</span>
              </button>
              <button
                onClick={() => setCheckoutOpen(true)}
                disabled={items.length === 0}
                className="flex flex-col items-center gap-1 p-2 bg-green-100 text-green-700 rounded hover:bg-green-200 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <CreditCard size={18} />
                <span className="text-xs">Pay</span>
              </button>
            </div>

            {/* Customer Select */}
            <select
              id="customer-select"
              value={selectedCustomerId}
              onChange={(e) => handleCustomerChange(e.target.value)}
              className="w-full px-3 py-2 border border-gray-300 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent"
            >
              <option value="">Walk-in Customer</option>
              {customers.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </select>
          </div>
        </div>
      </div>

      {/* Held Orders Panel */}
      {heldOrders.length > 0 && (
        <div className="bg-yellow-50 border-t border-yellow-200 p-4">
          <h3 className="font-semibold text-yellow-900 mb-2 flex items-center gap-2">
            <Pause size={18} />
            Held Orders ({heldOrders.length})
          </h3>
          <div className="flex gap-3 overflow-x-auto">
            {heldOrders.map((order) => (
              <button
                key={order.id}
                onClick={() => handleRecallOrder(order.id)}
                className="bg-white border border-yellow-300 rounded-lg p-3 hover:bg-yellow-100 min-w-[200px] text-start"
              >
                <p className="font-semibold">{order.orderNumber}</p>
                <p className="text-sm text-gray-600">{order.items.length} items</p>
                <p className="text-sm font-bold text-yellow-700">${Number(order.totalAmount).toFixed(2)}</p>
              </button>
            ))}
          </div>
        </div>
      )}

      {/* Checkout Modal */}
      {checkoutOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg p-6 w-[30rem] max-w-[92vw] max-h-[90vh] overflow-y-auto">
            <h2 className="text-2xl font-bold mb-4">Payment</h2>
            <div className="text-3xl font-bold text-center mb-6 text-blue-600">
              ${total.toFixed(2)}
            </div>
            {/* Coupon Code */}
            <div className="mb-4">
              <div className="flex gap-2">
                <input
                  type="text"
                  value={couponCode}
                  onChange={e => { setCouponCode(e.target.value); setCouponError(''); }}
                  placeholder="Coupon code"
                  className="flex-1 px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-blue-500"
                />
                <button onClick={handleApplyCoupon} className="px-3 py-2 bg-gray-200 text-gray-700 rounded-lg text-sm hover:bg-gray-300">Apply</button>
              </div>
              {couponApplied && <div className="text-xs text-green-600 mt-1">Coupon "{couponApplied.code}" applied!</div>}
              {couponError && <div className="text-xs text-red-600 mt-1">{couponError}</div>}
            </div>

            {/* Stored-value redemption step (gift card / store credit) */}
            {pendingMethod === 'GIFT_CARD' && (
              <div className="mb-4 p-3 border border-blue-200 bg-blue-50 rounded-lg">
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-semibold text-blue-900 flex items-center gap-2">
                    <Gift size={16} /> Redeem Gift Card
                  </h3>
                  <button onClick={resetStoredValueStep} className="text-xs text-gray-500 hover:text-gray-700">Back</button>
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={giftCardNumber}
                    onChange={(e) => { setGiftCardNumber(e.target.value); setGiftCardError(''); }}
                    placeholder="Card number (GC-XXXX-XXXX-XXXX)"
                    className="flex-1 px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-blue-500"
                  />
                  <button
                    onClick={handleLookupGiftCard}
                    disabled={lookingUpCard}
                    className="px-3 py-2 bg-gray-200 text-gray-700 rounded-lg text-sm hover:bg-gray-300 disabled:opacity-50"
                  >
                    {lookingUpCard ? '…' : 'Lookup'}
                  </button>
                </div>
                {giftCardInfo && (
                  <div className="mt-2 text-xs">
                    <span className="font-medium">{giftCardInfo.cardNumber}</span>
                    {' — '}balance <span className="font-semibold">${Number(giftCardInfo.balance).toFixed(2)}</span>
                    {' '}<span className="text-gray-500">({giftCardInfo.status})</span>
                    {giftCardInfo.redeemable && Number(giftCardInfo.balance) < total && (
                      <span className="text-red-600"> — insufficient for ${total.toFixed(2)}</span>
                    )}
                  </div>
                )}
                {giftCardError && <div className="mt-1 text-xs text-red-600">{giftCardError}</div>}
                <button
                  onClick={() => handleCheckout('GIFT_CARD', giftCardNumber.trim())}
                  disabled={processing || !giftCardInfo?.redeemable || Number(giftCardInfo?.balance ?? 0) < total}
                  className="mt-3 w-full p-2 bg-blue-600 text-white rounded-lg text-sm font-medium hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  Redeem &amp; Pay ${total.toFixed(2)}
                </button>
              </div>
            )}

            {pendingMethod === 'STORE_CREDIT' && (
              <div className="mb-4 p-3 border border-emerald-200 bg-emerald-50 rounded-lg">
                <div className="flex items-center justify-between mb-2">
                  <h3 className="text-sm font-semibold text-emerald-900 flex items-center gap-2">
                    <Wallet size={16} /> Redeem Store Credit
                  </h3>
                  <button onClick={resetStoredValueStep} className="text-xs text-gray-500 hover:text-gray-700">Back</button>
                </div>
                {!selectedCustomerId ? (
                  <p className="text-xs text-gray-600">Select a customer below to load their store credit balance.</p>
                ) : (
                  <>
                    <div className="text-xs">
                      Available credit:{' '}
                      <span className="font-semibold">
                        {loadingCredit ? '…' : `$${(storeCreditTotal ?? 0).toFixed(2)}`}
                      </span>
                      {storeCreditTotal !== null && storeCreditTotal < total && (
                        <span className="text-red-600"> — insufficient for ${total.toFixed(2)}</span>
                      )}
                    </div>
                    {giftCardError && <div className="mt-1 text-xs text-red-600">{giftCardError}</div>}
                    <button
                      onClick={() => handleCheckout('STORE_CREDIT')}
                      disabled={processing || loadingCredit || (storeCreditTotal ?? 0) < total}
                      className="mt-3 w-full p-2 bg-emerald-600 text-white rounded-lg text-sm font-medium hover:bg-emerald-700 disabled:opacity-50 disabled:cursor-not-allowed"
                    >
                      Redeem &amp; Pay ${total.toFixed(2)}
                    </button>
                  </>
                )}
              </div>
            )}

            <div className="space-y-3">
              {/* Quick-access methods */}
              <div className="grid grid-cols-2 gap-2">
                {quickMethods.map((m) => {
                  const Icon = CATEGORY_ICON[m.category] || CreditCard;
                  return (
                    <button
                      key={m.id}
                      onClick={() => selectPaymentMethod(m.id)}
                      disabled={processing}
                      className="flex items-center justify-center gap-2 p-3 bg-blue-600 text-white rounded-lg hover:bg-blue-700 disabled:opacity-50 text-sm font-medium"
                    >
                      <Icon size={18} />
                      <span className="truncate">{m.name}</span>
                    </button>
                  );
                })}
              </div>

              {/* Expand the full global catalog */}
              <button
                onClick={() => setShowAllMethods((s) => !s)}
                disabled={processing}
                className="w-full flex items-center justify-center gap-2 p-2 text-sm text-gray-600 bg-gray-100 rounded-lg hover:bg-gray-200 disabled:opacity-50"
              >
                {showAllMethods ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                {showAllMethods ? 'Show fewer methods' : `All payment methods (${inStoreMethods.length})`}
              </button>

              {showAllMethods && (
                <div>
                  <input
                    type="text"
                    value={methodSearch}
                    onChange={(e) => setMethodSearch(e.target.value)}
                    placeholder="Search payment methods…"
                    className="w-full px-3 py-2 border rounded-lg text-sm mb-2 focus:ring-2 focus:ring-blue-500"
                  />
                  <div className="max-h-64 overflow-y-auto space-y-3 pr-1">
                    {methodGroups.map((g) => {
                      const Icon = CATEGORY_ICON[g.category];
                      return (
                        <div key={g.category}>
                          <div className="flex items-center gap-2 text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">
                            {Icon ? <Icon size={14} /> : null}
                            {g.label}
                          </div>
                          <div className="grid grid-cols-2 gap-2">
                            {g.methods.map((m) => (
                              <button
                                key={m.id}
                                onClick={() => selectPaymentMethod(m.id)}
                                disabled={processing}
                                className="flex items-center gap-2 p-2 border rounded-lg hover:bg-blue-50 hover:border-blue-400 disabled:opacity-50 text-sm text-gray-700"
                              >
                                <span className="truncate">{m.name}</span>
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                    {methodGroups.length === 0 && (
                      <p className="text-sm text-gray-500 text-center py-4">
                        No methods match "{methodSearch}".
                      </p>
                    )}
                  </div>
                </div>
              )}

              <button
                onClick={() => { setCheckoutOpen(false); resetStoredValueStep(); }}
                disabled={processing}
                className="w-full p-3 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300 disabled:opacity-50"
              >
                Cancel
              </button>
            </div>
            {processing && (
              <div className="mt-4 text-center text-gray-600">
                Processing payment...
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── Scale / PLU keypad (§6) ─────────────────────────────────────── */}
      {scaleOpen && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg p-6 w-[24rem] max-w-[92vw]">
            <div className="flex items-start justify-between mb-3">
              <h2 className="text-lg font-bold flex items-center gap-2">
                <Scale size={18} /> Scale / PLU entry
              </h2>
              <button onClick={() => setScaleOpen(false)} className="text-gray-400 hover:text-gray-600">
                <X size={18} />
              </button>
            </div>
            <p className="text-xs text-gray-500 mb-3">
              Scan a scale label, or type the PLU from the shelf edge. A weighed item asks for its amount next.
            </p>
            <input
              autoFocus
              value={scaleCode}
              onChange={(e) => { setScaleCode(e.target.value); setScaleError(''); }}
              onKeyDown={(e) => { if (e.key === 'Enter') void handleScaleSubmit(); }}
              placeholder="PLU or scale barcode"
              inputMode="numeric"
              className="w-full px-3 py-2 border rounded-lg font-mono text-lg tracking-wider focus:ring-2 focus:ring-blue-500"
            />
            {scaleError && <p className="mt-2 text-sm text-red-600">{scaleError}</p>}
            <div className="mt-4 flex gap-2">
              <button
                onClick={() => setScaleOpen(false)}
                className="flex-1 p-2 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300"
              >
                Cancel
              </button>
              <button
                onClick={() => void handleScaleSubmit()}
                disabled={scaleBusy || !scaleCode.trim()}
                className="flex-1 p-2 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:opacity-50"
              >
                {scaleBusy ? 'Looking up…' : 'Add to sale'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Weight entry (§6) ───────────────────────────────────────────── */}
      {weightProduct && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg p-6 w-[24rem] max-w-[92vw]">
            <h2 className="text-lg font-bold mb-1">{weightProduct.name}</h2>
            <p className="text-xs text-gray-500 mb-3">
              ${Number(weightProduct.price).toFixed(2)} / {String(weightProduct.unitOfMeasure || weightProduct.uom || 'kg').toLowerCase()}
            </p>
            <label className="block text-xs font-medium text-gray-600 mb-1">
              Amount ({String(weightProduct.unitOfMeasure || weightProduct.uom || 'KG').toLowerCase()})
            </label>
            <input
              autoFocus
              type="number"
              step="0.001"
              min="0"
              value={weightInput}
              onChange={(e) => setWeightInput(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') confirmWeight(); }}
              className="w-full px-3 py-2 border rounded-lg text-2xl font-mono text-end focus:ring-2 focus:ring-blue-500"
              placeholder="0.000"
            />
            {Number(weightInput) > 0 && (
              <p className="mt-2 text-sm text-gray-600">
                Line total:{' '}
                <strong>${(Number(weightProduct.price) * Number(weightInput)).toFixed(2)}</strong>
              </p>
            )}
            <div className="mt-4 flex gap-2">
              <button
                onClick={() => { setWeightProduct(null); setWeightInput(''); }}
                className="flex-1 p-2 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300"
              >
                Cancel
              </button>
              <button
                onClick={confirmWeight}
                disabled={!(Number(weightInput) > 0)}
                className="flex-1 p-2 bg-blue-600 text-white rounded-lg font-medium hover:bg-blue-700 disabled:opacity-50"
              >
                Add weighed item
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── Age verification (§6) ─────────────────────────────────────────
          The sale is already built and waiting: this modal records the evidence
          and replays it. A refusal keeps the basket exactly as it was. */}
      {agePrompt && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white rounded-lg p-6 w-[26rem] max-w-[92vw]">
            <h2 className="text-lg font-bold flex items-center gap-2 mb-1">
              <ShieldCheck size={18} className="text-rose-600" /> ID check required
            </h2>
            <p className="text-sm text-gray-600 mb-4">
              This basket contains an age-restricted item ({agePrompt.minAge}+). Record the check before taking payment.
            </p>
            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-gray-600 mb-1">Date of birth</label>
                <input
                  type="date"
                  value={ageForm.birthDate}
                  onChange={(e) => setAgeForm({ ...ageForm, birthDate: e.target.value })}
                  className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-blue-500"
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">Document</label>
                  <select
                    value={ageForm.documentType}
                    onChange={(e) => setAgeForm({ ...ageForm, documentType: e.target.value })}
                    className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-blue-500"
                  >
                    <option value="DRIVING_LICENCE">Driving licence</option>
                    <option value="PASSPORT">Passport</option>
                    <option value="NATIONAL_ID">National ID</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-600 mb-1">Last 4 characters</label>
                  <input
                    value={ageForm.documentLast4}
                    onChange={(e) => setAgeForm({ ...ageForm, documentLast4: e.target.value })}
                    maxLength={8}
                    className="w-full px-3 py-2 border rounded-lg text-sm focus:ring-2 focus:ring-blue-500"
                  />
                </div>
              </div>
              <label className="flex items-start gap-2 text-xs text-gray-600">
                <input
                  type="checkbox"
                  checked={ageForm.override}
                  onChange={(e) => setAgeForm({ ...ageForm, override: e.target.checked })}
                  className="mt-0.5"
                />
                <span>
                  Supervisor override — no document was produced. Recorded against this sale and your name; only a
                  manager may use it.
                </span>
              </label>
              {ageError && <p className="text-sm text-red-600">{ageError}</p>}
            </div>
            <div className="mt-5 flex gap-2">
              <button
                onClick={() => { setAgePrompt(null); setAgeError(''); }}
                className="flex-1 p-2 bg-gray-200 text-gray-700 rounded-lg hover:bg-gray-300"
              >
                Cancel sale
              </button>
              <button
                onClick={() => void confirmAgeGate()}
                disabled={ageBusy || (!ageForm.birthDate && !ageForm.override)}
                className="flex-1 p-2 bg-rose-600 text-white rounded-lg font-medium hover:bg-rose-700 disabled:opacity-50"
              >
                {ageBusy ? 'Recording…' : 'Verify & take payment'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Full-screen PIN pad: covers the basket and blocks the till until the
          cashier who owns this drawer enters their own code. */}
      <RegisterLockScreen
        open={registerLock.locked}
        cashierName={user?.name}
        registerName={registerLock.registerName}
        lockReason={registerLock.session?.lockReason}
        error={registerLock.unlockError}
        onUnlock={registerLock.unlock}
        onSignOut={signOut}
      />
    </div>
  );
}
