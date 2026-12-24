export interface Holding {
  readonly symbol: string;
  readonly quantity: number;
  readonly basisCents: number;
}

export interface PortfolioSnapshot {
  readonly cashCents: number;
  readonly holdings: readonly Holding[];
}

export interface OrderIntent {
  readonly side: 'buy' | 'sell';
  readonly symbol: string;
  readonly quantity: number;
}

export interface SelectedQuote {
  // The caller selects the USD price per share for the intent's symbol.
  readonly priceCents: number;
}

export interface OrderFill extends OrderIntent {
  readonly priceCents: number;
  readonly notionalCents: number;
  readonly basisReleasedCents: number;
  readonly executedAtMs: number;
}

export type OrderError =
  | 'INVALID_INPUT'
  | 'INSUFFICIENT_CASH'
  | 'INSUFFICIENT_HOLDINGS'
  | 'OVERFLOW';

export type OrderResult =
  | { readonly ok: true; readonly portfolio: PortfolioSnapshot; readonly fill: OrderFill }
  | { readonly ok: false; readonly error: OrderError };

function isNonnegativeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isPositiveInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function isNormalizedSymbol(symbol: string): boolean {
  return typeof symbol === 'string' && symbol.length > 0 && symbol === symbol.trim();
}

function isValidPortfolio(portfolio: PortfolioSnapshot): boolean {
  if (
    !portfolio ||
    !isNonnegativeInteger(portfolio.cashCents) ||
    !Array.isArray(portfolio.holdings)
  ) {
    return false;
  }
  const symbols = new Set<string>();
  for (const holding of portfolio.holdings) {
    if (
      !holding ||
      !isNormalizedSymbol(holding.symbol) ||
      !isPositiveInteger(holding.quantity) ||
      !isNonnegativeInteger(holding.basisCents) ||
      symbols.has(holding.symbol)
    ) {
      return false;
    }
    symbols.add(holding.symbol);
  }
  return true;
}

function isValidIntent(intent: OrderIntent): boolean {
  return (
    Boolean(intent) &&
    (intent.side === 'buy' || intent.side === 'sell') &&
    isNormalizedSymbol(intent.symbol) &&
    isPositiveInteger(intent.quantity)
  );
}

/** Execute a normalized intent at the caller's selected quote and epoch-millisecond time. */
export function executeOrder(
  portfolio: PortfolioSnapshot,
  intent: OrderIntent,
  quote: SelectedQuote,
  executedAtMs: number
): OrderResult {
  if (
    !isValidIntent(intent) ||
    !isPositiveInteger(quote?.priceCents) ||
    !Number.isSafeInteger(executedAtMs) ||
    !isValidPortfolio(portfolio)
  ) {
    return { ok: false, error: 'INVALID_INPUT' };
  }

  const { side, symbol, quantity } = intent;
  const { priceCents } = quote;
  const notionalCents = priceCents * quantity;
  if (!Number.isSafeInteger(notionalCents)) {
    return { ok: false, error: 'OVERFLOW' };
  }
  const index = portfolio.holdings.findIndex((holding) => holding.symbol === symbol);
  const existing = portfolio.holdings[index];
  const holdings = [...portfolio.holdings];
  let cashCents: number;
  let basisReleasedCents = 0;

  if (side === 'buy') {
    if (notionalCents > portfolio.cashCents) {
      return { ok: false, error: 'INSUFFICIENT_CASH' };
    }
    cashCents = portfolio.cashCents - notionalCents;
    const updated = {
      symbol,
      quantity: (existing?.quantity ?? 0) + quantity,
      basisCents: (existing?.basisCents ?? 0) + notionalCents,
    };
    if (!Number.isSafeInteger(updated.quantity) || !Number.isSafeInteger(updated.basisCents)) {
      return { ok: false, error: 'OVERFLOW' };
    }
    if (existing) holdings[index] = updated;
    else holdings.push(updated);
  } else {
    if (!existing || quantity > existing.quantity) {
      return { ok: false, error: 'INSUFFICIENT_HOLDINGS' };
    }
    cashCents = portfolio.cashCents + notionalCents;
    if (!Number.isSafeInteger(cashCents)) {
      return { ok: false, error: 'OVERFLOW' };
    }
    if (quantity === existing.quantity) {
      basisReleasedCents = existing.basisCents;
      holdings.splice(index, 1);
    } else {
      // The product can exceed the safe-integer range even though the quotient cannot.
      basisReleasedCents = Number(
        (BigInt(existing.basisCents) * BigInt(quantity)) / BigInt(existing.quantity)
      );
      holdings[index] = {
        symbol,
        quantity: existing.quantity - quantity,
        basisCents: existing.basisCents - basisReleasedCents,
      };
    }
  }

  return {
    ok: true,
    portfolio: { cashCents, holdings },
    fill: { side, symbol, quantity, priceCents, notionalCents, basisReleasedCents, executedAtMs },
  };
}
