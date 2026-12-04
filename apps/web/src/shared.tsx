import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';

export type ApiUser = {
  id?: string;
  fullName: string;
  email: string;
  loyaltyPoints: number;
  role?: 'CUSTOMER' | 'RESTAURANT' | 'RIDER' | 'ADMIN';
  isAuthorityAdmin?: boolean;
  emailVerified?: boolean;
  emailVerifiedAt?: string | null;
};

export type CustomerUser = Omit<ApiUser, 'emailVerified'> & { emailVerified: boolean };

export function toCustomerUser(user: ApiUser): CustomerUser {
  return { ...user, emailVerified: user.emailVerified ?? Boolean(user.emailVerifiedAt) };
}

export const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

export type DeliveryAddress = {
  label?: string;
  recipientName?: string;
  phone?: string;
  line1?: string;
  line2?: string | null;
  city?: string;
  state?: string | null;
  postalCode?: string;
  country?: string;
  latitude?: number;
  longitude?: number;
};

export function formatMoney(cents: number) {
  return new Intl.NumberFormat('ms-MY', { style: 'currency', currency: 'MYR' }).format(cents / 100);
}

export function formatDeliveryAddress(address: DeliveryAddress | null) {
  if (!address) return 'Delivery address not provided';
  return [address.line1, address.line2, address.city, address.state, address.postalCode, address.country]
    .filter(Boolean)
    .join(', ');
}

export function paymentMethodLabel(value?: 'CASH' | 'STRIPE') {
  return value === 'STRIPE' ? 'Stripe' : 'Cash on delivery';
}

export type RiderVehicle = {
  id: string;
  vehicleType: 'SCOOTER' | 'MOTORCYCLE';
  plateNumber: string | null;
  make: string | null;
  model: string | null;
  colour: string | null;
  capacityKg: number | null;
  isActive: boolean;
  updatedAt: string;
};

export type RiderProfile = {
  userId: string;
  verificationStatus: 'DRAFT' | 'PENDING' | 'APPROVED' | 'REJECTED' | 'SUSPENDED';
  availabilityStatus: 'OFFLINE' | 'ONLINE' | 'ON_DELIVERY';
  emergencyContactName: string | null;
  emergencyContactPhone: string | null;
  currentLatitude: number | null;
  currentLongitude: number | null;
  currentLocationAccuracyMeters: number | null;
  currentLocationAt: string | null;
  verificationSubmittedAt: string | null;
  verifiedAt: string | null;
  verificationNote: string | null;
  activeVehicle: RiderVehicle | null;
};

export type RiderDocument = {
  id: string;
  documentType: 'NATIONAL_ID' | 'DRIVING_LICENSE' | 'VEHICLE_REGISTRATION' | 'INSURANCE';
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  expiresAt: string | null;
  reviewNote: string | null;
  createdAt: string;
};

export function riderStatusStyle(status: string) {
  if (status === 'APPROVED' || status === 'ONLINE' || status === 'PAID') return 'bg-emerald-100 text-emerald-800';
  if (status === 'PENDING' || status === 'ON_DELIVERY' || status === 'APPROVED') return 'bg-amber-100 text-amber-800';
  if (status === 'REJECTED' || status === 'SUSPENDED' || status === 'OFFLINE' || status === 'VOID')
    return 'bg-red-100 text-red-800';
  return 'bg-slate-100 text-slate-700';
}

export function riderStatusLabel(status: string) {
  return status
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, (letter: string) => letter.toUpperCase());
}

export const money = new Intl.NumberFormat('en-MY', { style: 'currency', currency: 'MYR' });

export function StatusMetric({
  label,
  value,
  detail,
  style,
}: {
  label: string;
  value: string;
  detail: string;
  style: string;
}) {
  return (
    <article className="rounded-2xl bg-white p-5 shadow-sm ring-1 ring-slate-200">
      <p className="text-xs font-bold uppercase tracking-[.14em] text-slate-500">{label}</p>
      <p className={`mt-3 inline-block rounded-full px-3 py-1.5 text-base font-black ${style}`}>{value}</p>
      <p className="mt-3 text-xs leading-5 text-slate-500">{detail}</p>
    </article>
  );
}

export function Modal({
  title,
  children,
  onClose,
  wide = false,
  eyebrow = 'Menu editor',
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  wide?: boolean;
  eyebrow?: string;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleId = useId();

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    const focusableElements = dialog?.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    (focusableElements?.[0] || dialog)?.focus();

    return () => {
      if (previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, []);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;

    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusableElements = dialog.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    const first = focusableElements[0];
    const last = focusableElements[focusableElements.length - 1];

    if (!first || !last) {
      event.preventDefault();
      dialog.focus();
    } else if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-end bg-ink/40 p-0 sm:items-center sm:justify-center sm:p-6">
      <div
        ref={dialogRef}
        className={`max-h-[94vh] w-full overflow-y-auto rounded-t-3xl bg-white p-5 shadow-2xl sm:rounded-3xl sm:p-7 ${wide ? 'sm:max-w-4xl' : 'sm:max-w-xl'}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
      >
        <div className="mb-6 flex items-start justify-between gap-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-[.16em] text-brand">{eyebrow}</p>
            <h2 id={titleId} className="mt-1 text-2xl font-black">
              {title}
            </h2>
          </div>
          <button
            type="button"
            className="grid h-9 w-9 place-items-center rounded-full text-xl text-slate-500 hover:bg-slate-100"
            aria-label="Close"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

export function paymentStatusNote(status?: string | null) {
  switch (status) {
    case 'UNPAID':
      return 'awaiting payment';
    case 'PAID':
      return 'paid';
    case 'REFUND_PENDING':
      return 'refund in progress';
    case 'REFUNDED':
      return 'refunded';
    case 'PARTIALLY_REFUNDED':
      return 'partially refunded';
    default:
      return '';
  }
}

export function disputeStatusNote(status?: string | null) {
  switch (status) {
    case 'needs_response':
    case 'warning_needs_response':
      return 'card dispute needs a response';
    case 'under_review':
    case 'warning_under_review':
      return 'card dispute under review';
    case 'warning_closed':
      return 'card dispute closed';
    case 'charge_refunded':
      return 'card dispute closed after a refund';
    case 'won':
      return 'card dispute won';
    case 'lost':
      return 'card dispute lost';
    default:
      return status ? 'card dispute open' : '';
  }
}

export function Brand() {
  return (
    <div className="flex items-center gap-3">
      <span className="mahbub-mark" aria-hidden="true">
        M
      </span>
      <span>
        <span className="block text-xl font-black leading-none text-ink">Mahbub</span>
        <span className="mt-1 block text-xs text-brand">Pasar to your door</span>
      </span>
    </div>
  );
}
