import { useEffect, useState } from 'react';
import { useParams } from 'react-router-dom';
import { api } from '../api/client';
import { Printer, FileText } from 'lucide-react';

// ─── Public digital e-receipt (/r/:token) ────────────────────────────────────
// The customer-facing half of the QR / digital e-receipt delivery option. Reached
// by scanning the QR (or opening the link) minted by POST /api/receipts/:id/share.
// The token is a signed JWT, so this page needs NO login and NEVER exposes more
// than the customer copy of one receipt: no merchant cost lines, no card data
// beyond what the processor already prints on a customer slip.
interface PublicReceipt {
  storeName: string;
  storeAddress: string;
  storePhone: string;
  orderNumber: string;
  orderDate: string;
  locationName: string;
  cashierName: string;
  items: Array<{ name: string; variant: string | null; quantity: number; unitPrice: number; total: number }>;
  subtotal: number;
  discount: number;
  tax: number;
  tip: number;
  total: number;
  payments: Array<{ method: string; amount: number }>;
  change: number;
  receiptFooter: string;
  currency: string;
  currencySymbol?: string;
}

export default function PublicReceiptPage() {
  const { token } = useParams<{ token: string }>();
  const [data, setData] = useState<PublicReceipt | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'invalid'>('loading');

  useEffect(() => {
    (async () => {
      if (!token) { setState('invalid'); return; }
      try {
        const res = await api.getPublicReceipt(token);
        if (res?.success && res.data) { setData(res.data); setState('ready'); }
        else setState('invalid');
      } catch {
        setState('invalid');
      }
    })();
  }, [token]);

  if (state === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="text-center">
          <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary-600 mx-auto" />
          <p className="mt-4 text-gray-600">Loading receipt…</p>
        </div>
      </div>
    );
  }

  if (state === 'invalid' || !data) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50 px-4">
        <div className="max-w-sm text-center bg-white rounded-lg shadow p-8">
          <FileText size={32} className="mx-auto text-gray-400" />
          <h1 className="mt-3 text-lg font-semibold text-gray-800">Receipt unavailable</h1>
          <p className="mt-2 text-sm text-gray-500">
            This receipt link is invalid or has expired. Ask the store to re-send or reprint it.
          </p>
        </div>
      </div>
    );
  }

  const sym = data.currencySymbol || '$';
  const money = (n: number) => `${sym}${Number(n || 0).toFixed(2)}`;

  return (
    <div className="min-h-screen bg-gray-50 py-8 px-4">
      <div className="max-w-md mx-auto">
        <div className="mb-3 flex justify-end print:hidden">
          <button
            onClick={() => window.print()}
            className="flex items-center gap-2 px-3 py-1.5 text-sm rounded-lg bg-ink-900 text-gold-300 hover:bg-ink-800"
          >
            <Printer size={16} /> Print
          </button>
        </div>

        <div className="bg-white rounded-lg shadow-lg p-6 print:shadow-none">
          <div className="text-center border-b-2 border-gray-200 pb-4 mb-4">
            <h1 className="text-2xl font-bold text-ink-900">{data.storeName}</h1>
            {data.storeAddress && <p className="text-sm text-gray-500 mt-1">{data.storeAddress}</p>}
            {data.storePhone && <p className="text-sm text-gray-500">{data.storePhone}</p>}
          </div>

          <div className="flex justify-between text-sm text-gray-600 mb-4">
            <span>Receipt <strong className="text-gray-800">{data.orderNumber}</strong></span>
            <span>{new Date(data.orderDate).toLocaleString()}</span>
          </div>

          <table className="w-full text-sm mb-4">
            <tbody>
              {data.items.map((it, i) => (
                <tr key={i} className="border-b border-gray-100">
                  <td className="py-2">
                    {it.quantity} × {it.name}
                    {it.variant && <span className="text-gray-400"> ({it.variant})</span>}
                  </td>
                  <td className="py-2 text-end font-medium">{money(it.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="text-sm space-y-1 mb-4">
            <div className="flex justify-between text-gray-600"><span>Subtotal</span><span>{money(data.subtotal)}</span></div>
            {data.discount > 0 && <div className="flex justify-between text-red-600"><span>Discount</span><span>-{money(data.discount)}</span></div>}
            <div className="flex justify-between text-gray-600"><span>Tax</span><span>{money(data.tax)}</span></div>
            {data.tip > 0 && <div className="flex justify-between text-gray-600"><span>Tip</span><span>{money(data.tip)}</span></div>}
            <div className="flex justify-between text-lg font-bold text-ink-900 pt-2 border-t border-gray-200"><span>Total</span><span>{money(data.total)}</span></div>
          </div>

          <div className="text-sm border-t border-gray-200 pt-3 mb-4">
            {data.payments.map((p, i) => (
              <div key={i} className="flex justify-between text-gray-600">
                <span>{p.method}</span><span className="font-medium text-gray-800">{money(p.amount)}</span>
              </div>
            ))}
            {data.change > 0 && (
              <div className="flex justify-between text-green-600 font-medium mt-1"><span>Change</span><span>{money(data.change)}</span></div>
            )}
          </div>

          <p className="text-center text-sm text-gray-500 whitespace-pre-line border-t-2 border-gray-200 pt-4">
            {data.receiptFooter}
          </p>
        </div>
      </div>
    </div>
  );
}
