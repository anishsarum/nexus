import type { OrderIntent, PortfolioSnapshot } from '../order';

export interface PriceObservation {
  readonly priceCents: number;
  readonly availableAtMs: number;
}

/** Fixture order is chronological; include sessions even when a price is missing. */
export interface ReplaySession {
  readonly date: string;
  readonly openAtMs: number;
  readonly closeAtMs: number;
  readonly open?: PriceObservation;
  readonly close?: PriceObservation;
}

export interface SentimentObservation {
  readonly id: string;
  readonly publishedAtMs: number;
  readonly availableAtMs: number;
  /** Precomputed score in [-1, 1]. */
  readonly score: number;
}

export interface ReplayFixture {
  readonly symbol: string;
  readonly sessions: readonly ReplaySession[];
  readonly news: readonly SentimentObservation[];
}

/** The runner provides only observations known at decision time. */
export interface StrategyInput {
  readonly symbol: string;
  readonly atMs: number;
  readonly sessionDate: string;
  readonly closes: readonly (PriceObservation & { readonly sessionDate: string })[];
  readonly news: readonly SentimentObservation[];
  readonly portfolio: PortfolioSnapshot;
}

export interface DecisionEvidence {
  readonly closeDates: readonly string[];
  readonly newsIds: readonly string[];
  readonly macd?: number;
  readonly signal?: number;
  readonly sentiment?: number;
}

export type StrategyDecision = {
  readonly reason: string;
  readonly evidence: DecisionEvidence;
} & ({ readonly kind: 'skip' } | { readonly kind: 'order'; readonly intent: OrderIntent });

export interface ReplayStrategy {
  readonly version: string;
  readonly config: Readonly<Record<string, number>>;
  // eslint-disable-next-line no-unused-vars -- Parameter name belongs to a type signature.
  readonly decide: (input: StrategyInput) => StrategyDecision;
}
