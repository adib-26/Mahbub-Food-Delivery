import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api } from './api';
import { usePolling } from './live';

type TicketStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | 'CLOSED';
type TicketPriority = 'LOW' | 'NORMAL' | 'HIGH' | 'URGENT';
type Ticket = {
  id: string;
  orderId: string | null;
  status: TicketStatus;
  priority: TicketPriority;
  subject: string;
  createdAt: string;
  updatedAt: string;
  restaurantName?: string | null;
  orderStatus?: string | null;
  customerName?: string;
  customerEmail?: string;
  assigneeName?: string | null;
  messageCount?: number;
};
type TicketMessage = {
  id: string;
  authorUserId: string | null;
  body: string;
  createdAt: string;
  authorType: 'CUSTOMER' | 'SUPPORT';
  isInternal?: boolean;
};
type TicketDetail = { ticket: Ticket; messages: TicketMessage[] };
type OrderChoice = { id: string; restaurantName: string | null; status: string; createdAt: string };

const statusStyles: Record<TicketStatus, string> = {
  OPEN: 'bg-amber-100 text-amber-800',
  IN_PROGRESS: 'bg-sky-100 text-sky-800',
  RESOLVED: 'bg-emerald-100 text-emerald-800',
  CLOSED: 'bg-slate-200 text-slate-700',
};
const priorityStyles: Record<TicketPriority, string> = {
  LOW: 'bg-slate-100 text-slate-700',
  NORMAL: 'bg-slate-100 text-slate-700',
  HIGH: 'bg-orange-100 text-orange-800',
  URGENT: 'bg-red-100 text-red-800',
};
const label = (value: string) =>
  value
    .replace(/_/g, ' ')
    .toLowerCase()
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
const when = (value: string) =>
  new Date(value).toLocaleString('en-MY', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const problem = (error: unknown) =>
  error instanceof Error ? error.message : 'Something went wrong. Please try again.';

function TicketConversation({
  detail,
  staff = false,
  onRefresh,
}: {
  detail: TicketDetail;
  staff?: boolean;
  onRefresh: () => Promise<void>;
}) {
  const [message, setMessage] = useState('');
  const [internal, setInternal] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!message.trim()) return;
    setBusy(true);
    setError('');
    try {
      await api(
        staff ? `/admin/support-tickets/${detail.ticket.id}/messages` : `/support-tickets/${detail.ticket.id}/messages`,
        {
          method: 'POST',
          body: JSON.stringify(staff ? { message: message.trim(), internal } : { message: message.trim() }),
        },
      );
      setMessage('');
      setInternal(false);
      await onRefresh();
    } catch (requestError) {
      setError(problem(requestError));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="rounded-3xl bg-white p-5 shadow-sm ring-1 ring-slate-200 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-xs font-bold uppercase tracking-[.15em] text-brand">Support case</p>
          <h3 className="mt-1 text-xl font-black">{detail.ticket.subject}</h3>
          <p className="mt-1 text-sm text-slate-500">
            {detail.ticket.restaurantName || 'General support'}
            {detail.ticket.orderId ? ` · Order ${detail.ticket.orderId.slice(0, 8).toUpperCase()}` : ''}
          </p>
        </div>
        <div className="flex gap-2">
          <span className={`rounded-full px-2.5 py-1 text-[11px] font-black ${statusStyles[detail.ticket.status]}`}>
            {label(detail.ticket.status)}
          </span>
          {staff && (
            <span
              className={`rounded-full px-2.5 py-1 text-[11px] font-black ${priorityStyles[detail.ticket.priority]}`}
            >
              {label(detail.ticket.priority)}
            </span>
          )}
        </div>
      </div>
      <div className="mt-5 max-h-[28rem] space-y-3 overflow-y-auto rounded-2xl bg-slate-50 p-3 sm:p-4">
        {detail.messages.map((item) => (
          <div
            key={item.id}
            className={`max-w-[88%] rounded-2xl p-3 text-sm ${item.isInternal ? 'border border-violet-200 bg-violet-50 text-violet-950' : item.authorType === 'SUPPORT' ? 'ml-auto bg-brand text-white' : 'bg-white text-slate-700 shadow-sm'}`}
          >
            <p
              className={`text-[10px] font-black uppercase tracking-wide ${item.authorType === 'SUPPORT' && !item.isInternal ? 'text-emerald-100' : 'text-slate-400'}`}
            >
              {item.isInternal ? 'Internal note' : item.authorType === 'SUPPORT' ? 'Support' : 'You'} ·{' '}
              {when(item.createdAt)}
            </p>
            <p className="mt-1 whitespace-pre-wrap leading-6">{item.body}</p>
          </div>
        ))}
      </div>
      {error && <p className="mt-3 rounded-xl bg-red-50 p-3 text-sm text-red-700">{error}</p>}
      <form className="mt-4" onSubmit={(event) => void send(event)}>
        <label className="block text-sm font-bold text-slate-700">
          {staff ? 'Reply or leave a case note' : 'Reply to support'}
          <textarea
            required
            maxLength={4000}
            className="field mt-1 min-h-24 !mb-0 resize-y"
            value={message}
            onChange={(event) => setMessage(event.target.value)}
            placeholder={
              staff ? 'Write a clear response for the customer.' : 'Add any useful details for the support team.'
            }
          />
        </label>
        {staff && (
          <label className="mt-3 flex items-center gap-2 text-sm font-semibold text-slate-600">
            <input type="checkbox" checked={internal} onChange={(event) => setInternal(event.target.checked)} />{' '}
            Internal note — not visible to the customer
          </label>
        )}
        <button
          type="submit"
          disabled={busy}
          className="mt-3 rounded-xl bg-brand px-4 py-3 text-sm font-bold text-white disabled:opacity-60"
        >
          {busy ? 'Sending…' : staff ? 'Send update' : 'Send message'}
        </button>
      </form>
    </section>
  );
}

export function CustomerSupportPanel({ initialOrderId }: { initialOrderId?: string } = {}) {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [orders, setOrders] = useState<OrderChoice[]>([]);
  const [selected, setSelected] = useState<TicketDetail | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selected?.ticket.id ?? null;
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  // "Get help" on an order opens this form with that order already chosen.
  const [orderId, setOrderId] = useState(initialOrderId || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function load() {
    const [ticketResponse, orderResponse] = await Promise.all([
      api<{ tickets: Ticket[] }>('/support-tickets'),
      api<{ orders: OrderChoice[] }>('/orders'),
    ]);
    setTickets(ticketResponse.tickets);
    setOrders(orderResponse.orders);
  }
  async function open(id: string) {
    try {
      setSelected(await api<TicketDetail>(`/support-tickets/${id}`));
    } catch (requestError) {
      setError(problem(requestError));
    }
  }
  useEffect(() => {
    void load().catch((requestError) => setError(problem(requestError)));
  }, []);
  // Refresh the list and the open conversation, so replies from the support team appear
  // without reopening the case.
  usePolling(async () => {
    await load();
    const openId = selectedIdRef.current;
    if (openId) {
      const detail = await api<TicketDetail>(`/support-tickets/${openId}`);
      if (selectedIdRef.current === openId) setSelected(detail);
    }
  }, 30_000);
  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const response = await api<{ ticket: Ticket }>('/support-tickets', {
        method: 'POST',
        body: JSON.stringify({ subject, message, ...(orderId ? { orderId } : {}) }),
      });
      setSubject('');
      setMessage('');
      setOrderId('');
      await load();
      await open(response.ticket.id);
    } catch (requestError) {
      setError(problem(requestError));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-6">
      <section className="rounded-3xl bg-ink p-6 text-white shadow-sm sm:p-7">
        <p className="text-xs font-bold uppercase tracking-[.16em] text-emerald-200">Customer care</p>
        <h2 className="mt-2 text-3xl font-black">Get help with an order</h2>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-300">
          Open a case with the support team. Keep all updates in one secure, order-linked conversation.
        </p>
      </section>
      {error && <p className="rounded-2xl bg-red-50 p-4 text-sm text-red-700">{error}</p>}
      <div className="grid gap-6 xl:grid-cols-[minmax(300px,0.85fr)_minmax(0,1.4fr)]">
        <form
          className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200"
          onSubmit={(event) => void create(event)}
        >
          <p className="text-sm font-bold uppercase tracking-[.15em] text-brand">New request</p>
          <h3 className="mt-1 text-xl font-black">How can we help?</h3>
          <label className="mt-5 block text-sm font-bold text-slate-700">
            Related order <span className="font-normal text-slate-400">(optional)</span>
            <select
              className="field mt-1 !mb-0 bg-white"
              value={orderId}
              onChange={(event) => setOrderId(event.target.value)}
            >
              <option value="">General support request</option>
              {orders.map((order) => (
                <option key={order.id} value={order.id}>
                  {order.restaurantName || 'Restaurant order'} · {order.id.slice(0, 8).toUpperCase()} ·{' '}
                  {label(order.status)}
                </option>
              ))}
            </select>
          </label>
          <label className="mt-4 block text-sm font-bold text-slate-700">
            Subject
            <input
              required
              minLength={3}
              maxLength={160}
              className="field mt-1 !mb-0"
              value={subject}
              onChange={(event) => setSubject(event.target.value)}
              placeholder="e.g. My delivery is delayed"
            />
          </label>
          <label className="mt-4 block text-sm font-bold text-slate-700">
            What happened?
            <textarea
              required
              minLength={1}
              maxLength={4000}
              className="field mt-1 min-h-28 !mb-0 resize-y"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              placeholder="Include the details our team needs to help quickly."
            />
          </label>
          <button
            disabled={busy}
            className="mt-5 w-full rounded-xl bg-brand px-4 py-3 text-sm font-bold text-white disabled:opacity-60"
          >
            {busy ? 'Opening request…' : 'Open support request'}
          </button>
        </form>
        <div className="space-y-5">
          <section className="rounded-3xl bg-white p-6 shadow-sm ring-1 ring-slate-200">
            <div className="flex items-center justify-between">
              <div>
                <p className="text-sm font-bold uppercase tracking-[.15em] text-brand">Your requests</p>
                <h3 className="mt-1 text-xl font-black">Support history</h3>
              </div>
              <button
                type="button"
                className="text-sm font-bold text-brand hover:underline"
                onClick={() => void load()}
              >
                Refresh
              </button>
            </div>
            <div className="mt-5 space-y-3">
              {tickets.length === 0 ? (
                <p className="rounded-xl bg-slate-50 p-5 text-sm text-slate-500">No support requests yet.</p>
              ) : (
                tickets.map((ticket) => (
                  <button
                    key={ticket.id}
                    type="button"
                    onClick={() => void open(ticket.id)}
                    className="w-full rounded-2xl border border-slate-200 p-4 text-left hover:border-brand hover:bg-emerald-50/30"
                  >
                    <div className="flex justify-between gap-3">
                      <p className="font-black">{ticket.subject}</p>
                      <span
                        className={`shrink-0 rounded-full px-2 py-1 text-[10px] font-black ${statusStyles[ticket.status]}`}
                      >
                        {label(ticket.status)}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-500">
                      {ticket.restaurantName || 'General support'} · Updated {when(ticket.updatedAt)}
                    </p>
                  </button>
                ))
              )}
            </div>
          </section>
          {selected && (
            <TicketConversation
              // A new key per case clears a half-typed reply when another case is opened.
              key={selected.ticket.id}
              detail={selected}
              onRefresh={async () => {
                await open(selected.ticket.id);
                await load();
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

export function AuthoritySupportPanel() {
  const [tickets, setTickets] = useState<Ticket[]>([]);
  const [selected, setSelected] = useState<TicketDetail | null>(null);
  const [filter, setFilter] = useState<TicketStatus | 'ALL'>('OPEN');
  const [error, setError] = useState('');
  async function load() {
    const response = await api<{ tickets: Ticket[] }>(
      `/admin/support-tickets${filter === 'ALL' ? '' : `?status=${filter}`}`,
    );
    setTickets(response.tickets);
  }
  async function open(id: string) {
    try {
      setSelected(await api<TicketDetail>(`/admin/support-tickets/${id}`));
    } catch (requestError) {
      setError(problem(requestError));
    }
  }
  useEffect(() => {
    void load().catch((requestError) => setError(problem(requestError)));
    const timer = window.setInterval(() => void load().catch(() => undefined), 15_000);
    return () => window.clearInterval(timer);
  }, [filter]);
  async function update(ticket: Ticket, status?: TicketStatus, priority?: TicketPriority) {
    try {
      await api(`/admin/support-tickets/${ticket.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ ...(status ? { status } : {}), ...(priority ? { priority } : {}) }),
      });
      await load();
      await open(ticket.id);
    } catch (requestError) {
      setError(problem(requestError));
    }
  }
  return (
    <section className="mx-auto max-w-7xl px-5 py-6 sm:px-8 sm:py-8" aria-labelledby="support-desk-heading">
      <div>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-sm font-bold uppercase tracking-[.18em] text-brand">Customer operations</p>
            <h2 id="support-desk-heading" className="mt-2 text-3xl font-black">
              Support desk
            </h2>
            <p className="mt-2 max-w-2xl text-slate-500">
              Triage customer cases by urgency, keep replies tied to the order, and preserve internal case notes.
            </p>
          </div>
          <label className="text-sm font-bold text-slate-700">
            Queue status
            <select
              className="field mt-1 !mb-0 bg-white"
              value={filter}
              onChange={(event) => setFilter(event.target.value as TicketStatus | 'ALL')}
            >
              <option value="ALL">All cases</option>
              {(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'] as TicketStatus[]).map((status) => (
                <option key={status} value={status}>
                  {label(status)}
                </option>
              ))}
            </select>
          </label>
        </div>
        {error && <p className="mt-5 rounded-2xl bg-red-50 p-4 text-sm text-red-700">{error}</p>}
        <div className="mt-7 grid gap-6 xl:grid-cols-[minmax(300px,0.85fr)_minmax(0,1.4fr)]">
          <div className="space-y-3">
            {tickets.length === 0 ? (
              <p className="rounded-2xl border border-dashed border-slate-300 bg-white p-6 text-sm text-slate-500">
                No cases in this queue.
              </p>
            ) : (
              tickets.map((ticket) => (
                <article key={ticket.id} className="rounded-2xl bg-white p-4 shadow-sm ring-1 ring-slate-200">
                  <button type="button" className="w-full text-left" onClick={() => void open(ticket.id)}>
                    <div className="flex justify-between gap-3">
                      <div>
                        <p className="font-black">{ticket.subject}</p>
                        <p className="mt-1 text-xs text-slate-500">
                          {ticket.customerName} · {ticket.restaurantName || 'General'} · {ticket.messageCount || 0}{' '}
                          messages
                        </p>
                      </div>
                      <span
                        className={`h-fit rounded-full px-2 py-1 text-[10px] font-black ${priorityStyles[ticket.priority]}`}
                      >
                        {label(ticket.priority)}
                      </span>
                    </div>
                  </button>
                  <div className="mt-3 flex flex-wrap gap-2">
                    <select
                      className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-bold"
                      value={ticket.status}
                      onChange={(event) => void update(ticket, event.target.value as TicketStatus)}
                    >
                      {(['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'] as TicketStatus[]).map((status) => (
                        <option key={status} value={status}>
                          {label(status)}
                        </option>
                      ))}
                    </select>
                    <select
                      className="rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs font-bold"
                      value={ticket.priority}
                      onChange={(event) => void update(ticket, undefined, event.target.value as TicketPriority)}
                    >
                      {(['LOW', 'NORMAL', 'HIGH', 'URGENT'] as TicketPriority[]).map((priority) => (
                        <option key={priority} value={priority}>
                          {label(priority)}
                        </option>
                      ))}
                    </select>
                  </div>
                </article>
              ))
            )}
          </div>
          <div>
            {selected ? (
              <TicketConversation
                key={selected.ticket.id}
                detail={selected}
                staff
                onRefresh={async () => {
                  await open(selected.ticket.id);
                  await load();
                }}
              />
            ) : (
              <div className="rounded-3xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-500">
                Select a case to review its full conversation.
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
