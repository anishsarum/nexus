import { Router, type Request } from 'express';
import auth from '../middleware/auth';
import type { createMongoOrderRepository } from '../trading/mongo-order-repository';
import type { PortfolioSnapshot } from '../trading/order';
import type { TradeQuoteProvider } from '../trading/trade-quote';

type OrderStore = Pick<
  ReturnType<typeof createMongoOrderRepository>,
  'getPortfolio' | 'findOutcome' | 'commit'
>;

const errors = {
  INVALID_INPUT: [400, 'Enter a symbol, a positive whole-share quantity, and a valid order ID.'],
  INSUFFICIENT_CASH: [422, 'Insufficient cash for this order.'],
  INSUFFICIENT_HOLDINGS: [422, 'Insufficient holdings for this order.'],
  OVERFLOW: [422, 'This order exceeds the supported size.'],
  POSITION_BASIS_CHANGED: [409, 'The share basis for this position cannot be verified.'],
  STALE_EXECUTION_QUOTE: [409, 'A more recent execution quote has already been used.'],
  ORDER_ID_CONFLICT: [409, 'This order ID is already associated with a different order.'],
  UNSUPPORTED_SYMBOL: [422, 'This symbol is not supported for paper trading.'],
  QUOTE_UNAVAILABLE: [503, 'The latest completed session close is unavailable. Try again.'],
} as const;

function portfolioView(snapshot: PortfolioSnapshot) {
  return {
    cash: snapshot.cashCents / 100,
    holdings: snapshot.holdings.map(({ symbol, quantity, basisCents }) => ({
      symbol,
      quantity,
      avgPrice: basisCents / quantity / 100,
    })),
  };
}

function portfolioId(req: Request): string | undefined {
  const id = (req as Request & { user?: { id?: unknown } }).user?.id;
  if (typeof id === 'string' && /^[a-f\d]{24}$/i.test(id)) return id.toLowerCase();
}

const uuid = /^[a-f\d]{8}-[a-f\d]{4}-4[a-f\d]{3}-[89ab][a-f\d]{3}-[a-f\d]{12}$/i;
const supportedSymbolSyntax = /^[A-Z0-9][A-Z0-9.-]{0,14}$/;

export function createPaperTradingRouter({
  store,
  getQuote,
  nowMs = Date.now,
}: {
  store: OrderStore;
  getQuote: TradeQuoteProvider;
  nowMs?: () => number;
}) {
  const router = Router();
  const deny = { error: 'Authorization denied.', code: 'UNAUTHORIZED' };
  const unavailable = {
    error: 'Portfolio service unavailable. Try again.',
    code: 'PORTFOLIO_UNAVAILABLE',
  };
  router.get('/', auth, async (req, res) => {
    const id = portfolioId(req);
    if (!id) return res.status(401).json(deny);
    try {
      return res.json(portfolioView(await store.getPortfolio(id)));
    } catch (error) {
      globalThis.console.error('Paper portfolio read failed:', error);
      return res.status(503).json(unavailable);
    }
  });

  for (const side of ['buy', 'sell'] as const) {
    router.post(`/${side}`, auth, async (req, res) => {
      const id = portfolioId(req);
      if (!id) return res.status(401).json(deny);
      const sendError = (code: keyof typeof errors) => {
        const [status, error] = errors[code];
        return res.status(status).json({ code, error });
      };
      const { orderId, symbol, quantity } = (req.body ?? {}) as Record<string, unknown>;
      if (
        typeof orderId !== 'string' ||
        !uuid.test(orderId) ||
        typeof symbol !== 'string' ||
        typeof quantity !== 'number' ||
        !Number.isSafeInteger(quantity) ||
        quantity <= 0
      )
        return sendError('INVALID_INPUT');
      const normalizedSymbol = symbol.trim().toUpperCase();
      if (!supportedSymbolSyntax.test(normalizedSymbol)) return sendError('INVALID_INPUT');
      const key = orderId.toLowerCase();
      const intent = { side, symbol: normalizedSymbol, quantity };
      try {
        let result = await store.findOutcome(id, key, intent);
        if (!result) {
          const time = nowMs();
          const quote = await getQuote(intent.symbol, new Date(time).toISOString());
          if (!quote.ok) {
            // Another request may have committed the same order while this lookup was in flight.
            result = await store.findOutcome(id, key, intent);
            if (!result) return sendError(quote.code);
          } else {
            result = await store.commit({
              portfolioId: id,
              orderId: key,
              intent,
              quote: quote.quote,
            });
          }
        }
        if (!result.ok) return sendError(result.error);
        return res.json({
          orderId: key,
          fill: result.fill,
          portfolio: portfolioView(result.portfolio),
        });
      } catch (error) {
        globalThis.console.error('Paper order submission failed:', error);
        return res.status(503).json(unavailable);
      }
    });
  }
  return router;
}
