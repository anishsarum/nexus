import { useEffect, useRef, useState } from 'react';
import { Box, Button, Paper, Stack, Typography } from '@mui/material';
import axios from 'axios';
import { useAuth } from '../../context/AuthContext';
import type { ReplayReport, ReplayTimelineEntry, PortfolioSnapshot } from './report';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const metric = new Intl.NumberFormat('en-US', { maximumFractionDigits: 4 });
const money = (cents: number) => usd.format(cents / 100);

const reasons: Readonly<Record<string, string>> = {
  MACD_WARMUP: 'Not enough closing prices to calculate MACD and its signal line.',
  MISSING_CURRENT_CLOSE: 'The closing price was not available at decision time.',
  ALREADY_HOLDING: 'The sandbox already holds this symbol.',
  MACD_NOT_BULLISH: 'MACD was not above its signal line.',
  NO_KNOWN_SENTIMENT: 'No news in the lookback window was available at decision time.',
  SENTIMENT_BELOW_THRESHOLD: 'Average news sentiment was below the buy threshold.',
  BULLISH_MACD_AND_SENTIMENT:
    'MACD was above its signal line and news sentiment met the buy threshold.',
  NO_NEXT_SESSION: 'There was no next session in the fixture.',
  MISSING_OPEN: 'The next session had no opening price.',
  INVALID_OPEN_PRICE: 'The opening price was invalid.',
  INVALID_OPEN_AVAILABILITY: 'The opening price had an invalid availability timestamp.',
  OPEN_NOT_AVAILABLE: 'The price was not yet available at the next session’s open.',
  SYMBOL_MISMATCH: 'The order symbol did not match the replay symbol.',
  INVALID_INPUT: 'The simulated order had invalid inputs.',
  INSUFFICIENT_CASH: 'The sandbox did not have enough cash.',
  INSUFFICIENT_HOLDINGS: 'The sandbox did not hold enough shares.',
  OVERFLOW: 'The simulated order exceeded numeric limits.',
};

const configLabels: Readonly<Record<string, string>> = {
  fastPeriod: 'MACD fast period (sessions)',
  slowPeriod: 'MACD slow period (sessions)',
  signalPeriod: 'MACD signal period (sessions)',
  minSentiment: 'Minimum news sentiment',
  newsLookbackMs: 'News lookback (days)',
  quantity: 'Shares per buy',
};

function ReplayTime({ atMs }: { atMs: number }) {
  const iso = new Date(atMs).toISOString();
  return <time dateTime={iso}>{iso.slice(0, 19).replace('T', ' ')} UTC</time>;
}

function JournalEntry({ entry }: { entry: ReplayTimelineEntry }) {
  const { sessionDate, decisionAtMs, decision, targetOpen, outcome } = entry;
  const { closeDates, newsIds, macd, signal, sentiment } = decision.evidence;
  const action =
    decision.kind === 'skip' ? 'Skip' : decision.intent.side === 'buy' ? 'Buy' : 'Sell';

  return (
    <Box component="li" sx={{ mb: 2 }}>
      <Paper variant="outlined" sx={{ p: 2, overflowWrap: 'anywhere' }}>
        <Typography component="h3" variant="subtitle1" fontWeight="bold">
          {sessionDate} · {action}
        </Typography>
        <Typography component="p" variant="body2">
          Decision at session close: <ReplayTime atMs={decisionAtMs} />
        </Typography>
        <Typography component="p" variant="body2">
          <strong>Reason:</strong> {reasons[decision.reason] ?? decision.reason}
        </Typography>
        <Box component="details" open={decision.kind === 'order'} sx={{ my: 1 }}>
          <Box component="summary" sx={{ cursor: 'pointer', minHeight: 24 }}>
            Decision evidence
          </Box>
          <Box component="ul" sx={{ my: 0.5, pl: 3 }}>
            <li>
              Known closes ({closeDates.length}): {closeDates.join(', ') || 'None'}
            </li>
            <li>Known news: {newsIds.join(', ') || 'None'}</li>
            <li>MACD (cents): {macd === undefined ? 'Unavailable' : metric.format(macd)}</li>
            <li>Signal (cents): {signal === undefined ? 'Unavailable' : metric.format(signal)}</li>
            <li>
              News sentiment: {sentiment === undefined ? 'Unavailable' : metric.format(sentiment)}
            </li>
          </Box>
        </Box>
        {decision.kind === 'order' && (
          <>
            <Typography component="p" variant="body2">
              Simulated order: {action} {decision.intent.quantity} × {decision.intent.symbol}
            </Typography>
            <Typography component="p" variant="body2">
              Target (next session open):{' '}
              {targetOpen ? <ReplayTime atMs={targetOpen.atMs} /> : 'None'}
            </Typography>
          </>
        )}
        <Typography component="p" variant="body2" sx={{ mt: 1 }}>
          <strong>Outcome:</strong>{' '}
          {outcome.kind === 'skipped' ? (
            'Skipped — no order placed.'
          ) : outcome.kind === 'filled' ? (
            <>
              Filled {outcome.fill.quantity} × {outcome.fill.symbol} at{' '}
              {money(outcome.fill.priceCents)} per share ({money(outcome.fill.notionalCents)} total)
              on <ReplayTime atMs={outcome.fill.executedAtMs} />.
            </>
          ) : (
            <>
              {outcome.kind === 'rejected' ? 'Rejected' : 'Not filled'} on{' '}
              <ReplayTime atMs={outcome.atMs} />. {reasons[outcome.reason] ?? outcome.reason}
            </>
          )}
        </Typography>
      </Paper>
    </Box>
  );
}

function SandboxPortfolio({ title, portfolio }: { title: string; portfolio: PortfolioSnapshot }) {
  return (
    <Paper component="section" variant="outlined" sx={{ p: 2 }}>
      <Typography component="h2" variant="h6">
        {title}
      </Typography>
      <Typography component="p">Cash: {money(portfolio.cashCents)}</Typography>
      {portfolio.holdings.length === 0 ? (
        <Typography component="p">No holdings.</Typography>
      ) : (
        <Box component="ul" sx={{ mt: 0.5, mb: 0, pl: 3 }}>
          {portfolio.holdings.map(({ symbol, quantity, basisCents }) => (
            <li key={symbol}>
              {quantity} × {symbol} (cost basis: {money(basisCents)})
            </li>
          ))}
        </Box>
      )}
    </Paper>
  );
}

export default function ReplayDemo() {
  const { token } = useAuth();
  const [report, setReport] = useState<ReplayReport | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);

  useEffect(() => {
    const previousTitle = document.title;
    document.title = `Replay Demo | ${previousTitle}`;
    return () => {
      document.title = previousTitle;
      request.current?.abort();
    };
  }, []);

  const runDemo = async () => {
    if (request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setRunning(true);
    setReport(null);
    setError('');
    try {
      const { data } = await axios.get<ReplayReport>('/api/v1/replay/demo', {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
        timeout: 10000,
        responseType: 'json',
        transitional: { silentJSONParsing: false },
      });
      if (
        !Array.isArray(data?.timeline) ||
        !Array.isArray(data.startingPortfolio?.holdings) ||
        !Array.isArray(data.endingPortfolio?.holdings) ||
        !data.strategyConfig
      ) {
        throw new Error('Invalid replay response');
      }
      if (!controller.signal.aborted) setReport(data);
    } catch (err) {
      if (controller.signal.aborted) return;
      const status = axios.isAxiosError(err) ? err.response?.status : undefined;
      setError(
        status === 401 || status === 403
          ? 'Your session could not be verified. Sign in again to run the demo.'
          : 'The replay could not be loaded. Choose Retry demo to try again.'
      );
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setRunning(false);
    }
  };

  return (
    <Stack component="main" spacing={2} sx={{ px: 2, pb: 4 }}>
      <Typography component="h1" variant="h4">
        Replay Demo
      </Typography>
      <Typography component="p">
        This demo uses synthetic prices and news. Orders are simulated: no live trading occurs, and
        your account cash and holdings are not affected.
      </Typography>
      <Box>
        <Button type="button" variant="contained" aria-disabled={running} onClick={runDemo}>
          {error ? 'Retry demo' : 'Run demo'}
        </Button>
        <Box role="status" sx={{ overflowWrap: 'anywhere' }}>
          {running && (
            <Typography component="p" sx={{ mt: 1 }}>
              Running demo…
            </Typography>
          )}
          {error && (
            <Typography component="p" sx={{ mt: 1 }}>
              Error: {error}
            </Typography>
          )}
          {report && (
            <Typography component="p" sx={{ mt: 1 }}>
              Replay complete: {report.timeline.length} session decisions.
            </Typography>
          )}
        </Box>
      </Box>
      {report && (
        <>
          <Paper component="section" variant="outlined" sx={{ p: 2, overflowWrap: 'anywhere' }}>
            <Typography component="h2" variant="h6">
              Strategy
            </Typography>
            <Typography component="p">
              {report.symbol} · {report.strategyVersion}
            </Typography>
            <Box component="dl" sx={{ my: 1, '& dd': { ml: 2 } }}>
              {Object.entries(report.strategyConfig).map(([name, value]) => (
                <div key={name}>
                  <dt>{configLabels[name] ?? name}</dt>
                  <dd>{metric.format(name === 'newsLookbackMs' ? value / 86_400_000 : value)}</dd>
                </div>
              ))}
            </Box>
          </Paper>
          <SandboxPortfolio
            title="Starting sandbox portfolio"
            portfolio={report.startingPortfolio}
          />
          <section>
            <Typography component="h2" variant="h6">
              Decision timeline
            </Typography>
            <Typography component="p" variant="body2">
              In session order. Decisions use only data available at the close; orders target the
              next session’s open.
            </Typography>
            <Box component="ol" sx={{ pl: 3, mb: 0 }}>
              {report.timeline.map((entry) => (
                <JournalEntry key={entry.sessionDate} entry={entry} />
              ))}
            </Box>
          </section>
          <SandboxPortfolio title="Ending sandbox portfolio" portfolio={report.endingPortfolio} />
        </>
      )}
    </Stack>
  );
}
