import axios from 'axios';

export type Side = 'buy' | 'sell';

type Intent = { side: Side; symbol: 'AAPL'; quantity: number };
export type OrderRequest = Intent & { orderId: string; sessionDate: string };

export interface Order {
  orderId: string;
  intent: Intent;
  status: 'pending' | 'filled' | 'rejected' | 'expired';
  target: { sessionDate: string; scheduledOpenAtMs: number; expiresAtMs: number };
  acceptedAtMs: number;
  resolvedAtMs?: number;
  observation?: { openedAtMs: number; observedAtMs: number; priceCents: number };
  fill?: { priceCents: number; quantity: number };
  reason?: string;
}

export interface NextOpenSnapshot {
  enabled: boolean;
  target: Order['target'] | null;
  portfolio: {
    cashCents: number;
    holdings: { symbol: string; quantity: number; basisCents: number }[];
  };
  orders: Order[];
}

const endpoint = '/api/v1/next-open';
const config = (token: string) => ({
  headers: { Authorization: `Bearer ${token}` },
  timeout: 15000,
});
const pendingOrders = new Map<string, OrderRequest>();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function storageKey(token: string) {
  // This unverified claim only scopes local retry state. The server authorizes the token.
  try {
    const payload = token.split('.')[1];
    if (!payload) return;
    const { userId } = JSON.parse(globalThis.atob(payload.replace(/-/g, '+').replace(/_/g, '/')));
    if (typeof userId === 'string' && userId) return `nexus:pending-next-open:${userId}`;
  } catch {
    // Keep retries in memory if the account claim is unavailable.
  }
}

export function readPendingOrder(token: string): OrderRequest | undefined {
  const key = storageKey(token);
  const pending = pendingOrders.get(key ?? token);
  if (pending) return pending;
  if (!key) return;
  try {
    const value: OrderRequest | null = JSON.parse(globalThis.sessionStorage.getItem(key) ?? 'null');
    if (
      value &&
      typeof value.orderId === 'string' &&
      uuid.test(value.orderId) &&
      (value.side === 'buy' || value.side === 'sell') &&
      value.symbol === 'AAPL' &&
      /^\d{4}-\d{2}-\d{2}$/.test(value.sessionDate) &&
      Number.isSafeInteger(value.quantity) &&
      value.quantity > 0
    )
      return value;
  } catch {
    // Storage is optional; the current page can still retry.
  }
}

export function savePendingOrder(token: string, order: OrderRequest) {
  const key = storageKey(token);
  pendingOrders.set(key ?? token, order);
  if (!key) return;
  try {
    globalThis.sessionStorage.setItem(key, JSON.stringify(order));
  } catch {
    // Retain the in-memory retry if storage is blocked.
  }
}

export function clearPendingOrder(token: string, orderId: string) {
  if (readPendingOrder(token)?.orderId !== orderId) return;
  const key = storageKey(token);
  pendingOrders.delete(key ?? token);
  if (!key) return;
  try {
    globalThis.sessionStorage.removeItem(key);
  } catch {
    // Storage may be blocked.
  }
}

export async function loadNextOpen(
  token: string,
  signal?: InstanceType<typeof globalThis.AbortController>['signal']
) {
  const { data } = await axios.get<NextOpenSnapshot>(endpoint, {
    ...config(token),
    ...(signal && { signal }),
  });
  if (
    typeof data?.enabled !== 'boolean' ||
    !Array.isArray(data.orders) ||
    !Array.isArray(data.portfolio?.holdings) ||
    !Number.isSafeInteger(data.portfolio.cashCents)
  ) {
    throw new Error('Invalid next-open account response.');
  }
  return data;
}

function confirmsOrder(order: Order | undefined, request: OrderRequest): order is Order {
  return (
    order?.orderId === request.orderId &&
    order.intent?.side === request.side &&
    order.intent.symbol === request.symbol &&
    order.intent.quantity === request.quantity &&
    order.target?.sessionDate === request.sessionDate &&
    ['pending', 'filled', 'rejected', 'expired'].includes(order.status)
  );
}

export async function placeNextOpenOrder(token: string, request: OrderRequest) {
  try {
    const { status, data } = await axios.post<{ order: Order }>(
      `${endpoint}/orders`,
      request,
      config(token)
    );
    const order = data?.order;
    if ((status !== 202 && status !== 200) || !confirmsOrder(order, request)) {
      throw new Error('Missing order confirmation.');
    }

    clearPendingOrder(token, request.orderId);
    return { order };
  } catch (err) {
    const response = axios.isAxiosError<{ error?: string }>(err) ? err.response : undefined;
    const message = response?.data?.error;
    if (response && [400, 409, 422].includes(response.status) && typeof message === 'string') {
      clearPendingOrder(token, request.orderId);
      return { error: message };
    }
    const retry =
      response?.status === 401 || response?.status === 403
        ? 'Sign in again and retry the same order.'
        : 'Retry the same order without placing a duplicate.';
    const detail = typeof message === 'string' ? `${message} ` : '';
    return { error: `${detail}Order status is unconfirmed. ${retry}`, unconfirmed: true };
  }
}
