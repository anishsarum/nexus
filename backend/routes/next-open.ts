/* eslint no-unused-vars: off, @typescript-eslint/no-unused-vars: error */
import { Router, type Request } from 'express';
import auth from '../middleware/auth';
import type { NextOpenTarget, createNextOpenStore } from '../trading/next-open-store';

type Store = Pick<
  ReturnType<typeof createNextOpenStore>,
  'getPortfolio' | 'getOrder' | 'listOrders' | 'accept'
>;
const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
function account(req: Request) {
  const id = (req as Request & { user?: { id?: unknown } }).user?.id;
  if (typeof id === 'string' && /^[a-f\d]{24}$/i.test(id)) return id.toLowerCase();
}

export function createNextOpenRouter({
  store,
  targetFor,
  enabled,
  nowMs = Date.now,
}: {
  store: Store;
  targetFor(acceptedAtMs: number): NextOpenTarget | undefined;
  enabled: boolean;
  nowMs?: () => number;
}) {
  const router = Router();
  const unavailable = {
    code: 'NEXT_OPEN_UNAVAILABLE',
    error: 'Next-open paper orders are currently unavailable.',
  };
  const denied = { code: 'UNAUTHORIZED', error: 'Authorization denied.' };
  const conflict = {
    code: 'ORDER_ID_CONFLICT',
    error: 'This order ID already has a different intent.',
  };
  router.use(auth);
  router.get('/', async (req, res) => {
    const portfolioId = account(req);
    if (!portfolioId) return res.status(401).json(denied);
    try {
      const [portfolio, orders] = await Promise.all([
        store.getPortfolio(portfolioId),
        store.listOrders(portfolioId),
      ]);
      const target = enabled ? targetFor(nowMs()) : undefined;
      return res.json({ enabled, target: target ?? null, portfolio, orders });
    } catch {
      return res.status(503).json(unavailable);
    }
  });
  router.post('/orders', async (req, res) => {
    const portfolioId = account(req);
    if (!portfolioId) return res.status(401).json(denied);
    const { orderId, side, symbol, quantity, sessionDate } = (req.body ?? {}) as Record<
      string,
      unknown
    >;
    if (
      typeof orderId !== 'string' ||
      !uuid.test(orderId) ||
      (side !== 'buy' && side !== 'sell') ||
      symbol !== 'AAPL' ||
      typeof sessionDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate) ||
      typeof quantity !== 'number' ||
      !Number.isSafeInteger(quantity) ||
      quantity <= 0
    ) {
      return res
        .status(400)
        .json({ code: 'INVALID_INPUT', error: 'Submit a positive whole-share AAPL order.' });
    }
    const key = orderId.toLowerCase();
    const intent = { side, symbol, quantity } as const;
    const acceptedAtMs = nowMs();
    const target = enabled ? targetFor(acceptedAtMs) : undefined;
    try {
      if (!target || target.sessionDate !== sessionDate) {
        const prior = await store.getOrder(portfolioId, key);
        if (prior) {
          if (
            prior.intent.side !== side ||
            prior.intent.symbol !== symbol ||
            prior.intent.quantity !== quantity ||
            prior.target.sessionDate !== sessionDate
          ) {
            return res.status(409).json(conflict);
          }
          return res.json({ order: prior });
        }
        if (!target) return res.status(503).json(unavailable);
        return res
          .status(409)
          .json({
            code: 'TARGET_SESSION_CHANGED',
            error: 'Target session changed. Refresh and confirm the new session before submitting.',
          });
      }
      const outcome = await store.accept({
        portfolioId,
        orderId: key,
        intent,
        target,
        acceptedAtMs,
      });
      if (outcome.kind === 'conflict' || outcome.order.target.sessionDate !== sessionDate)
        return res.status(409).json(conflict);
      return res
        .status(outcome.order.status === 'pending' ? 202 : 200)
        .json({ order: outcome.order });
    } catch {
      return res.status(503).json(unavailable);
    }
  });
  return router;
}
