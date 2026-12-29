// Wire shape of backend/trading/replay/demo.ts (the CLI and HTTP response).
export interface PortfolioSnapshot {
  readonly cashCents: number;
  readonly holdings: readonly {
    readonly symbol: string;
    readonly quantity: number;
    readonly basisCents: number;
  }[];
}

interface OrderIntent {
  readonly side: 'buy' | 'sell';
  readonly symbol: string;
  readonly quantity: number;
}

interface OrderFill extends OrderIntent {
  readonly priceCents: number;
  readonly notionalCents: number;
  readonly basisReleasedCents: number;
  readonly executedAtMs: number;
}

type StrategyDecision = {
  readonly reason: string;
  readonly evidence: {
    readonly closeDates: readonly string[];
    readonly newsIds: readonly string[];
    readonly macd?: number;
    readonly signal?: number;
    readonly sentiment?: number;
  };
} & ({ readonly kind: 'skip' } | { readonly kind: 'order'; readonly intent: OrderIntent });

type ReplayOutcome = { readonly atMs: number } & (
  | { readonly kind: 'skipped' }
  | { readonly kind: 'filled'; readonly fill: OrderFill }
  | { readonly kind: 'rejected' | 'nonfill'; readonly reason: string }
);

export interface ReplayTimelineEntry {
  readonly sessionDate: string;
  readonly decisionAtMs: number;
  readonly decision: StrategyDecision;
  readonly targetOpen: { readonly sessionDate: string; readonly atMs: number } | null;
  readonly outcome: ReplayOutcome;
}

export interface ReplayReport {
  readonly startingPortfolio: PortfolioSnapshot;
  readonly symbol: string;
  readonly strategyVersion: string;
  readonly strategyConfig: Readonly<Record<string, number>>;
  readonly timeline: readonly ReplayTimelineEntry[];
  readonly endingPortfolio: PortfolioSnapshot;
}
