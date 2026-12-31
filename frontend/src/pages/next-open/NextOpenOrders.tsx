import { useCallback, useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Alert, Box, Button, MenuItem, Paper, Stack, TextField, Typography } from '@mui/material';
import { useAuth } from '../../context/AuthContext';
import { loadNextOpen, placeNextOpenOrder, readPendingOrder, savePendingOrder } from './orders';
import type { NextOpenSnapshot, Order, Side } from './orders';

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const easternTime = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'short',
});
const statuses = { pending: 'Pending', filled: 'Filled', rejected: 'Rejected', expired: 'Expired' };

function Timestamp({ ms }: { ms: number }) {
  const date = new Date(ms);
  return <time dateTime={date.toISOString()}>{easternTime.format(date)}</time>;
}

function JournalEntry({ order }: { order: Order }) {
  const { intent, status, target, observation, fill } = order;
  return (
    <Paper component="li" variant="outlined" sx={{ p: 2, overflowWrap: 'anywhere' }}>
      <Typography component="h3" variant="subtitle1">
        {intent.side === 'buy' ? 'Buy' : 'Sell'} {intent.quantity} {intent.symbol} —{' '}
        {statuses[status]}
      </Typography>
      <Typography variant="body2">Target session: {target.sessionDate}</Typography>
      <Typography variant="body2">
        Scheduled market open: <Timestamp ms={target.scheduledOpenAtMs} />
      </Typography>
      <Typography variant="body2">
        Order deadline: <Timestamp ms={target.expiresAtMs} />
      </Typography>
      {observation && (
        <>
          <Typography variant="body2">
            Market open time: <Timestamp ms={observation.openedAtMs} />
          </Typography>
          <Typography variant="body2">
            Open observed at: <Timestamp ms={observation.observedAtMs} />
          </Typography>
          <Typography variant="body2">
            Observed open price: {money.format(observation.priceCents / 100)} per share
          </Typography>
        </>
      )}
      <Typography variant="body2">
        Order recorded at: <Timestamp ms={order.acceptedAtMs} />
      </Typography>
      {order.resolvedAtMs != null && (
        <Typography variant="body2">
          Resolution recorded at: <Timestamp ms={order.resolvedAtMs} />
        </Typography>
      )}
      {fill && (
        <Typography variant="body2">
          Simulated fill: {fill.quantity} shares at {money.format(fill.priceCents / 100)} per share
        </Typography>
      )}
      {order.reason && <Typography variant="body2">Reason: {order.reason}</Typography>}
      <Typography variant="caption" color="text.secondary">
        Order ID: {order.orderId}
      </Typography>
    </Paper>
  );
}

function AccountOrders({ token }: { token: string }) {
  const [snapshot, setSnapshot] = useState<NextOpenSnapshot>();
  const [pending, setPending] = useState(() => readPendingOrder(token));
  const [side, setSide] = useState<Side>(pending?.side ?? 'buy');
  const [quantity, setQuantity] = useState(pending ? String(pending.quantity) : '');
  const [loading, setLoading] = useState(true);
  const [refreshError, setRefreshError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [notice, setNotice] = useState('');
  const sending = useRef(false);
  const canSubmit = !loading && (!!pending || (!!snapshot?.target && !refreshError));
  const submitLabel = pending ? 'Retry same paper order' : 'Queue next-open paper order';

  const refresh = useCallback(
    async (controller?: InstanceType<typeof globalThis.AbortController>) => {
      setLoading(true);
      setRefreshError('');
      try {
        const data = await loadNextOpen(token, controller?.signal);
        if (!controller?.signal.aborted) setSnapshot(data);
      } catch {
        if (!controller?.signal.aborted) {
          setRefreshError('Could not load the simulated account. Use Refresh to try again.');
        }
      } finally {
        if (!controller?.signal.aborted) setLoading(false);
      }
    },
    [token]
  );

  useEffect(() => {
    const controller = new globalThis.AbortController();
    void refresh(controller);
    return () => controller.abort();
  }, [refresh]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (sending.current || !canSubmit) return;
    setSubmitError('');
    setNotice('');
    const shares = Number(quantity);
    if (!Number.isSafeInteger(shares) || shares < 1) {
      setSubmitError('Enter a positive whole number of shares.');
      return;
    }

    sending.current = true;
    setSubmitting(true);
    try {
      const request = pending ?? {
        orderId: globalThis.crypto.randomUUID(),
        side,
        symbol: 'AAPL' as const,
        quantity: shares,
        sessionDate: snapshot?.target?.sessionDate ?? '',
      };
      if (!request.sessionDate) return;
      savePendingOrder(token, request);
      setPending(request);
      const result = await placeNextOpenOrder(token, request);
      if (result.order) {
        setPending(undefined);
        setQuantity('');
        setNotice(
          `Order confirmed for session ${result.order.target.sessionDate}. Status: ${statuses[result.order.status]}.`
        );
        await refresh();
      } else {
        if (!result.unconfirmed) {
          setPending(undefined);
          await refresh();
        }
        setSubmitError(result.error);
      }
    } catch {
      setSubmitError(
        'Could not prepare or confirm the order. Try again in a secure browser context.'
      );
    } finally {
      sending.current = false;
      setSubmitting(false);
    }
  };

  return (
    <Stack component="main" spacing={3} sx={{ px: 2, pb: 4 }}>
      <Box>
        <Typography component="h1" variant="h4" gutterBottom>
          Next-open Paper Orders
        </Typography>
        <Alert severity="info" role="note">
          This is a separate simulated account from the dashboard and portfolio. No real trades are
          placed. AAPL orders wait for the target session’s regular market open and are processed
          after the open price is observed.
        </Alert>
      </Box>

      <Box component="section">
        <Typography component="h2" variant="h6" id="next-open-form">
          Place an AAPL paper order
        </Typography>
        {snapshot && !snapshot.target && (
          <Typography>
            New next-open orders are currently unavailable. Refresh to check again.
          </Typography>
        )}
        {(pending?.sessionDate ?? snapshot?.target?.sessionDate) && (
          <Typography>
            Target session: {pending?.sessionDate ?? snapshot?.target?.sessionDate}
          </Typography>
        )}
        {pending && (
          <Typography>Retry the unconfirmed order below using its original details.</Typography>
        )}
        <Stack
          component="form"
          aria-labelledby="next-open-form"
          onSubmit={submit}
          spacing={2}
          sx={{ mt: 2 }}
        >
          <TextField
            id="next-open-side"
            label="Side"
            select
            value={side}
            disabled={!!pending || submitting}
            onChange={(event) => setSide(event.target.value === 'sell' ? 'sell' : 'buy')}
          >
            <MenuItem value="buy">Buy</MenuItem>
            <MenuItem value="sell">Sell</MenuItem>
          </TextField>
          <TextField
            id="next-open-shares"
            label="AAPL shares"
            type="number"
            required
            value={quantity}
            disabled={!!pending || submitting}
            onChange={(event) => setQuantity(event.target.value)}
            slotProps={{ htmlInput: { min: 1, max: Number.MAX_SAFE_INTEGER, step: 1 } }}
            helperText="Enter a positive whole number of shares."
          />
          <Button type="submit" variant="contained" disabled={submitting || !canSubmit}>
            {submitting ? 'Submitting…' : submitLabel}
          </Button>
        </Stack>
        <Box role="status" sx={{ mt: 1 }}>
          {notice}
        </Box>
        {submitError && (
          <Alert severity="error" sx={{ mt: 2 }}>
            {submitError}
          </Alert>
        )}
      </Box>

      <Box component="section">
        <Stack direction="row" alignItems="center" justifyContent="space-between" spacing={1}>
          <Typography component="h2" variant="h6">
            Simulated portfolio
          </Typography>
          <Button
            type="button"
            variant="outlined"
            onClick={() => void refresh()}
            disabled={loading || submitting}
          >
            Refresh
          </Button>
        </Stack>
        <Box role="status" sx={{ my: 1 }}>
          {loading && 'Loading simulated account…'}
          {!loading && snapshot && !refreshError && 'Simulated account data loaded.'}
        </Box>
        {refreshError && <Alert severity="error">{refreshError}</Alert>}
        {snapshot && (
          <>
            <Typography>Cash: {money.format(snapshot.portfolio.cashCents / 100)}</Typography>
            <Typography component="h3" variant="subtitle1">
              Holdings
            </Typography>
            {snapshot.portfolio.holdings.length ? (
              <Box component="ul" sx={{ mt: 0 }}>
                {snapshot.portfolio.holdings.map(({ symbol, quantity: shares, basisCents }) => (
                  <li key={symbol}>
                    {symbol}: {shares} shares, cost basis {money.format(basisCents / 100)}
                  </li>
                ))}
              </Box>
            ) : (
              <Typography>No holdings yet.</Typography>
            )}
          </>
        )}
      </Box>

      <Box component="section">
        <Typography component="h2" variant="h6">
          Order journal
        </Typography>
        <Typography variant="body2" color="text.secondary">
          Times shown in US Eastern time.
        </Typography>
        {snapshot &&
          (snapshot.orders.length ? (
            <Stack component="ul" role="list" spacing={2} sx={{ listStyle: 'none', p: 0 }}>
              {snapshot.orders.map((order) => (
                <JournalEntry key={order.orderId} order={order} />
              ))}
            </Stack>
          ) : (
            <Typography>No orders yet.</Typography>
          ))}
      </Box>
    </Stack>
  );
}

export default function NextOpenOrders() {
  const { token } = useAuth();
  return <AccountOrders key={token} token={token} />;
}
