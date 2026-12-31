import { executeOrder } from '../order';
import type { OrderError, OrderFill, PortfolioSnapshot } from '../order';
import type { ReplayFixture, ReplaySession, ReplayStrategy, StrategyDecision } from './contracts';

export interface ReplayOpenTarget {
  readonly sessionDate: string;
  readonly atMs: number;
}

export type ReplayOutcome = { readonly atMs: number } & (
  | { readonly kind: 'skipped' }
  | { readonly kind: 'filled'; readonly fill: OrderFill }
  | { readonly kind: 'rejected'; readonly reason: OrderError | 'SYMBOL_MISMATCH' }
  | {
      readonly kind: 'nonfill';
      readonly reason:
        | 'NO_NEXT_SESSION'
        | 'MISSING_OPEN'
        | 'INVALID_OPEN_PRICE'
        | 'INVALID_OPEN_AVAILABILITY'
        | 'OPEN_NOT_AVAILABLE';
    }
);

export interface ReplayTimelineEntry {
  readonly sessionDate: string;
  readonly decisionAtMs: number;
  readonly decision: StrategyDecision;
  readonly targetOpen: ReplayOpenTarget | null;
  readonly outcome: ReplayOutcome;
}

export interface ReplayReport {
  readonly symbol: string;
  readonly strategyVersion: string;
  readonly strategyConfig: ReplayStrategy['config'];
  readonly timeline: readonly ReplayTimelineEntry[];
  readonly endingPortfolio: PortfolioSnapshot;
}

type PendingOrder = Omit<ReplayTimelineEntry, 'outcome'> & {
  readonly decision: Extract<StrategyDecision, { kind: 'order' }>;
  readonly targetOpen: ReplayOpenTarget;
};

function validateSessions(sessions: ReplayFixture['sessions']): void {
  let previous: ReplaySession | undefined;
  for (const session of sessions) {
    if (!session || !/^\d{4}-\d{2}-\d{2}$/.test(session.date)) {
      throw new RangeError('Replay session date must be YYYY-MM-DD');
    }
    const dateMs = Date.parse(session.date);
    if (!Number.isFinite(dateMs) || new Date(dateMs).toISOString().slice(0, 10) !== session.date) {
      throw new RangeError(`Invalid replay session date: ${session.date}`);
    }
    if (
      !Number.isSafeInteger(session.openAtMs) ||
      !Number.isSafeInteger(session.closeAtMs) ||
      session.openAtMs >= session.closeAtMs
    ) {
      throw new RangeError(`Invalid replay session timestamps: ${session.date}`);
    }
    if (previous && (previous.date >= session.date || previous.closeAtMs >= session.openAtMs)) {
      throw new RangeError(`Replay sessions must be ordered and nonoverlapping: ${session.date}`);
    }
    previous = session;
  }
}

function clonePortfolio(portfolio: PortfolioSnapshot): PortfolioSnapshot {
  return {
    cashCents: portfolio.cashCents,
    holdings: portfolio.holdings.map((holding) => ({ ...holding })),
  };
}

function cloneDecision(decision: StrategyDecision): StrategyDecision {
  const evidence = {
    ...decision.evidence,
    closeDates: [...decision.evidence.closeDates],
    newsIds: [...decision.evidence.newsIds],
  };
  return decision.kind === 'order'
    ? { ...decision, evidence, intent: { ...decision.intent } }
    : { ...decision, evidence };
}

function isPositivePrice(priceCents: number): boolean {
  return Number.isSafeInteger(priceCents) && priceCents > 0;
}

function resolveOpen(
  pending: PendingOrder,
  open: ReplaySession['open'],
  portfolio: PortfolioSnapshot
): { outcome: ReplayOutcome; portfolio: PortfolioSnapshot } {
  const { atMs } = pending.targetOpen;
  if (open === undefined) {
    return { portfolio, outcome: { kind: 'nonfill', atMs, reason: 'MISSING_OPEN' } };
  }
  if (!open || !isPositivePrice(open.priceCents)) {
    return { portfolio, outcome: { kind: 'nonfill', atMs, reason: 'INVALID_OPEN_PRICE' } };
  }
  if (!Number.isSafeInteger(open.availableAtMs) || open.availableAtMs < atMs) {
    return { portfolio, outcome: { kind: 'nonfill', atMs, reason: 'INVALID_OPEN_AVAILABILITY' } };
  }
  if (open.availableAtMs > atMs) {
    return { portfolio, outcome: { kind: 'nonfill', atMs, reason: 'OPEN_NOT_AVAILABLE' } };
  }
  const result = executeOrder(portfolio, pending.decision.intent, open, atMs);
  return result.ok
    ? { portfolio: result.portfolio, outcome: { kind: 'filled', atMs, fill: result.fill } }
    : { portfolio, outcome: { kind: 'rejected', atMs, reason: result.error } };
}

/** Evaluate a fixture close against the caller's portfolio, without replaying any trades. */
export function createReplayDecisionRunner(fixture: ReplayFixture, strategy: ReplayStrategy) {
  const { symbol, sessions } = fixture;
  validateSessions(sessions);
  const closes = sessions.flatMap(({ date, closeAtMs, close }) =>
    close &&
    isPositivePrice(close.priceCents) &&
    Number.isSafeInteger(close.availableAtMs) &&
    close.availableAtMs >= closeAtMs
      ? [{ priceCents: close.priceCents, availableAtMs: close.availableAtMs, sessionDate: date }]
      : []
  );
  const news = fixture.news.filter(
    (row) =>
      row &&
      typeof row.id === 'string' &&
      row.id.trim().length > 0 &&
      Number.isSafeInteger(row.publishedAtMs) &&
      Number.isSafeInteger(row.availableAtMs) &&
      row.availableAtMs >= row.publishedAtMs &&
      Number.isFinite(row.score) &&
      row.score >= -1 &&
      row.score <= 1
  );
  return (session: ReplaySession, portfolio: PortfolioSnapshot): StrategyDecision => {
    const { date: sessionDate, closeAtMs: atMs } = session;
    return cloneDecision(
      strategy.decide({
        symbol,
        atMs,
        sessionDate,
        closes: closes.filter((row) => row.availableAtMs <= atMs).map((row) => ({ ...row })),
        news: news
          .filter((row) => row.publishedAtMs <= atMs && row.availableAtMs <= atMs)
          .map((row) => ({ ...row })),
        portfolio: clonePortfolio(portfolio),
      })
    );
  };
}

/** Replay fixture time only. Bad schedules throw; malformed decision observations are ignored. */
export function runReplay(
  fixture: ReplayFixture,
  strategy: ReplayStrategy,
  startingPortfolio: PortfolioSnapshot
): ReplayReport {
  const { symbol, sessions } = fixture;
  const decide = createReplayDecisionRunner(fixture, strategy);
  const strategyVersion = strategy.version;
  const strategyConfig = { ...strategy.config };
  const timeline: ReplayTimelineEntry[] = [];
  let portfolio = clonePortfolio(startingPortfolio);
  let pending: PendingOrder | undefined;

  for (const [index, session] of sessions.entries()) {
    // This is the only opportunity to execute an order from the previous close.
    if (pending) {
      const resolved = resolveOpen(pending, session.open, portfolio);
      portfolio = resolved.portfolio;
      timeline.push({ ...pending, outcome: resolved.outcome });
      pending = undefined;
    }

    const { date: sessionDate, closeAtMs: atMs } = session;
    const decision = decide(session, portfolio);
    const entry = { sessionDate, decisionAtMs: atMs, decision };
    if (decision.kind === 'skip') {
      timeline.push({ ...entry, targetOpen: null, outcome: { kind: 'skipped', atMs } });
      continue;
    }

    const next = sessions[index + 1];
    const targetOpen = next ? { sessionDate: next.date, atMs: next.openAtMs } : null;
    if (decision.intent.symbol !== symbol) {
      timeline.push({
        ...entry,
        targetOpen,
        outcome: { kind: 'rejected', atMs, reason: 'SYMBOL_MISMATCH' },
      });
    } else if (!targetOpen) {
      timeline.push({
        ...entry,
        targetOpen,
        outcome: { kind: 'nonfill', atMs, reason: 'NO_NEXT_SESSION' },
      });
    } else {
      pending = { ...entry, decision, targetOpen };
    }
  }

  return { symbol, strategyVersion, strategyConfig, timeline, endingPortfolio: portfolio };
}
