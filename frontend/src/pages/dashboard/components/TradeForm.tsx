import React, { useId, useRef, useState } from 'react';
import { Card, CardContent, Typography, Button, Box, TextField, Alert, Stack } from '@mui/material';
import { formatOrderFill, submitOrder } from '../../portfolio/orders';

interface TradeFormProps {
  symbol: string;
  token: string;
  price?: number | null;
  onTrade?: (data: Awaited<ReturnType<typeof submitOrder>>) => void;
}

const TradeForm: React.FC<TradeFormProps> = ({ symbol, token, onTrade, price }) => {
  const headingId = useId();
  const quantityId = useId();
  const [quantity, setQuantity] = useState('0');
  const quantityInput = useRef<InstanceType<typeof globalThis.HTMLInputElement>>(null);
  const submitting = useRef(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');

  const handleTrade = async (side: 'buy' | 'sell') => {
    if (submitting.current || !quantityInput.current?.reportValidity()) return;

    const amount = Number(quantity);
    if (!Number.isSafeInteger(amount) || amount < 1) {
      setError('Enter a positive whole number of shares.');
      quantityInput.current.focus();
      return;
    }
    submitting.current = true;
    setLoading(true);
    setError('');
    setSuccess('');
    try {
      const result = await submitOrder(token, side, symbol, amount);
      setSuccess(formatOrderFill(result.fill));
      setQuantity('0');
      onTrade?.(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Trade failed');
    } finally {
      submitting.current = false;
      setLoading(false);
    }
  };

  return (
    <Card sx={{ mb: 2 }}>
      <CardContent>
        <Typography id={headingId} variant="h6">
          Trade {symbol}
        </Typography>
        <Stack
          component="form"
          method="post"
          aria-labelledby={headingId}
          onSubmit={(event) => event.preventDefault()}
          spacing={2}
          sx={{ mt: 2 }}
        >
          <TextField
            id={quantityId}
            inputRef={quantityInput}
            name="quantity"
            label="Quantity"
            type="number"
            value={quantity}
            onChange={(e) => setQuantity(e.target.value)}
            onWheel={(e) => e.target instanceof HTMLElement && e.target.blur()} // Prevent scroll increment
            slotProps={{ htmlInput: { min: 1, step: 1, max: Number.MAX_SAFE_INTEGER } }}
            disabled={loading}
            required
            fullWidth
          />
          {typeof price === 'number' && Number.isFinite(price) && price > 0 && (
            <Typography variant="subtitle1" sx={{ mt: 1 }}>
              Indicative total: <b>${(Number(quantity) * price).toFixed(2)}</b>
            </Typography>
          )}
          <Box sx={{ display: 'flex', gap: 2 }}>
            <Button
              variant="contained"
              color="success"
              type="button"
              onClick={() => void handleTrade('buy')}
              disabled={loading}
            >
              Buy
            </Button>
            <Button
              variant="contained"
              color="error"
              type="button"
              onClick={() => void handleTrade('sell')}
              disabled={loading}
            >
              Sell
            </Button>
          </Box>
          <Box role="status" aria-atomic="true" sx={{ '&:empty': { m: 0 } }}>
            {loading && <Typography>Submitting order…</Typography>}
            {error && (
              <Alert severity="error" role="presentation">
                {error}
              </Alert>
            )}
            {success && (
              <Alert severity="success" role="presentation">
                {success}
              </Alert>
            )}
          </Box>
        </Stack>
      </CardContent>
    </Card>
  );
};

export default TradeForm;
