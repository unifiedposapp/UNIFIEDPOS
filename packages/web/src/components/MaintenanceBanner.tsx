import { useEffect, useState } from 'react';
import { AlertTriangle, Clock } from 'lucide-react';
import { useI18n } from '../i18n/I18nProvider';
import { useAuthStore } from '../stores/authStore';
import {
  checkStatus,
  getMaintenanceNotice,
  subscribeMaintenance,
  type MaintenanceNotice,
} from '../services/maintenanceNotice';

/**
 * The merchant-facing half of the platform off switch.
 *
 * When an operator stops tenant traffic, every business call answers 503. Without
 * this banner that arrives as a screenful of failed panels and an explanation
 * nobody wrote - which is the opposite of what the message field exists for. With
 * it, the operator's own words and expected return time appear on every screen.
 *
 * It is mounted above the router in main.tsx rather than inside Layout, because a
 * person who cannot load their dashboard is exactly who needs to read it, and the
 * sign-in page renders outside the authenticated shell.
 *
 * Not dismissible: a platform-wide stop that each person can individually hide is a
 * notice that only the people who ignored it will still be seeing.
 */
export default function MaintenanceBanner() {
  const { t, localeTag } = useI18n();
  const role = useAuthStore((state) => state.user?.role);
  const [notice, setNotice] = useState<MaintenanceNotice | null>(() => getMaintenanceNotice());

  useEffect(() => {
    const unsubscribe = subscribeMaintenance(setNotice);
    // A page load during a window learns about it here rather than only after
    // several panels have already failed.
    void checkStatus();
    return unsubscribe;
  }, []);

  // An operator does not need to be told their own switch is on: the console header
  // already says it, with the control to turn it back off.
  if (!notice || role === 'SUPER_ADMIN') return null;

  const until = notice.until ? new Date(notice.until) : null;
  const untilLabel = until && !Number.isNaN(until.getTime())
    ? until.toLocaleString(localeTag, { dateStyle: 'medium', timeStyle: 'short' })
    : null;

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-0 z-[80] p-3 sm:p-4">
      <div
        role="alert"
        aria-live="assertive"
        className="pointer-events-auto mx-auto max-w-3xl rounded-2xl border border-amber-500/40 bg-amber-50 p-4 text-amber-950 shadow-lg"
      >
        <div className="flex items-start gap-3">
          <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-amber-500/15 text-amber-700">
            <AlertTriangle size={18} aria-hidden />
          </span>
          <div className="min-w-0 space-y-0.5">
            <div className="text-sm font-semibold">{t('maintenance.title')}</div>
            <p className="text-sm">{notice.message}</p>
            {untilLabel && (
              <p className="inline-flex items-center gap-1 text-xs text-amber-800">
                <Clock size={13} aria-hidden />
                {t('maintenance.backBy', { time: untilLabel })}
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
