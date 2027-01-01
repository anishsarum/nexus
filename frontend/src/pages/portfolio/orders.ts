import axios from 'axios';

export interface Holding {
  symbol: string;
  quantity: number;
  avgPrice: number;
}

type Side = 'buy' | 'sell';

interface OrderFill {
  side: Side;
  symbol: string;
  quantity: number;
  priceCents: number;
  notionalCents: number;
  sessionDate: string;
  closedAt: string;
}

interface OrderResult {
  orderId: string;
  fill: OrderFill;
  portfolio: { cash: number; holdings: Holding[] };
}

const pendingOrders = new Map<string, { orderId: string; sending: boolean }>();
const orderIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// The unverified claim only namespaces local UI state. The API still authorizes the bearer token.
function localAccountId(token: string): string | undefined {
  try {
    const [, payload] = token.split('.');
    if (!payload) return;
    const bytes = globalThis.atob(payload.replace(/-/g, '+').replace(/_/g, '/'));
    const claims = JSON.parse(
      new globalThis.TextDecoder().decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0)))
    );
    return typeof claims?.userId === 'string' && claims.userId ? claims.userId : undefined;
  } catch {
    return undefined;
  }
}

function readOrderId(key: string) {
  try {
    const value = globalThis.sessionStorage.getItem(key);
    if (value && orderIdPattern.test(value)) return value;
  } catch {
    // Unavailable storage falls back to the in-memory intent.
  }
}

function clearOrder(key: string, storageKey: string | undefined) {
  pendingOrders.delete(key);
  if (!storageKey) return;
  try {
    globalThis.sessionStorage.removeItem(storageKey);
  } catch {
    // Storage can be blocked even while the app remains usable.
  }
}

export async function submitOrder(token: string, side: Side, symbol: string, quantity: number) {
  symbol = symbol.trim().toUpperCase();
  const accountId = localAccountId(token);
  const storageKey = accountId
    ? `nexus:pending-order:${JSON.stringify([accountId, side, symbol, quantity])}`
    : undefined;
  // When the claim is unavailable, isolate retries by token in memory only.
  const key = storageKey ?? JSON.stringify([token, side, symbol, quantity]);
  const pending = pendingOrders.get(key) ?? {
    orderId: (storageKey && readOrderId(storageKey)) || globalThis.crypto.randomUUID(),
    sending: false,
  };
  if (pending.sending) throw new Error('This order is already being submitted.');
  pendingOrders.set(key, pending);
  pending.sending = true;

  let savedForReload = false;
  if (storageKey) {
    try {
      globalThis.sessionStorage.setItem(storageKey, pending.orderId);
      savedForReload = true;
    } catch {
      // Do not promise reload resilience if the retry ID could not be saved.
    }
  }

  try {
    const { data } = await axios.post<OrderResult>(
      `/api/v1/portfolio/${side}`,
      { orderId: pending.orderId, symbol, quantity },
      { headers: { Authorization: token ? `Bearer ${token}` : '' }, timeout: 15000 }
    );
    const fill = data?.fill;
    if (
      data?.orderId !== pending.orderId ||
      fill?.side !== side ||
      fill.symbol !== symbol ||
      fill.quantity !== quantity ||
      !Number.isSafeInteger(fill.priceCents) ||
      fill.priceCents <= 0 ||
      !fill.sessionDate ||
      !Number.isFinite(data.portfolio?.cash) ||
      !Array.isArray(data.portfolio?.holdings)
    ) {
      throw new Error('Order confirmation was missing or incomplete.');
    }
    clearOrder(key, storageKey);
    return data;
  } catch (err) {
    const response = axios.isAxiosError<{ error: string; code: string }>(err)
      ? err.response
      : undefined;
    const message = response?.data?.error;
    const status = response?.status;
    if (status && status >= 400 && status < 500 && ![401, 403, 408, 425, 429].includes(status)) {
      clearOrder(key, storageKey);
      throw new Error(message || 'Order rejected.');
    }
    const retry =
      status === 401 || status === 403
        ? 'Sign in again and retry the same order.'
        : 'Retry the same order.';
    const storageWarning = savedForReload ? '' : ' The retry ID could not be saved for reload.';
    const failure =
      status === 503 && response?.data?.code === 'QUOTE_UNAVAILABLE'
        ? `Verified quote unavailable for ${symbol}. No fill was made.`
        : message || 'Order status is unconfirmed.';
    throw new Error(`${failure} ${retry}${storageWarning}`);
  } finally {
    pending.sending = false;
  }
}

export function formatOrderFill(fill: OrderFill) {
  const action = fill.side === 'buy' ? 'Bought' : 'Sold';
  const cents = fill.priceCents % 100;
  const dollars = (fill.priceCents - cents) / 100;
  const price = `$${dollars}.${String(cents).padStart(2, '0')}`;
  return `${action} ${fill.quantity} ${fill.symbol} at ${price} per share. Exchange session: ${fill.sessionDate}.`;
}
