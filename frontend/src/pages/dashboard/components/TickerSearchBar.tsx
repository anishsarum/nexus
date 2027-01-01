import React from 'react';
import { Autocomplete, TextField, Alert, Box, Typography } from '@mui/material';

interface TickerSearchBarProps {
  tickerList: string[];
  tickerLoading: boolean;
  tickerError: string | null;
  symbol: string;
  inputValue: string;
  onInputChange: (value: string) => void;
  onSymbolChange: (symbol: string) => void;
}

const TickerSearchBar: React.FC<TickerSearchBarProps> = ({
  tickerList,
  tickerLoading,
  tickerError,
  symbol,
  inputValue,
  onInputChange,
  onSymbolChange,
}) => {
  return (
    <Box sx={{ minWidth: 0 }}>
      <Autocomplete
        freeSolo
        options={tickerList}
        value={symbol || null}
        inputValue={inputValue}
        onInputChange={(_event, value) => onInputChange(value.toUpperCase())}
        loading={tickerLoading}
        onChange={(_event, newValue) => onSymbolChange(newValue?.trim().toUpperCase() ?? '')}
        renderInput={(params) => {
          const { InputLabelProps, ...rest } = params;
          return (
            <TextField
              {...rest}
              label="Stock Symbol"
              placeholder="e.g. AAPL"
              size="small"
              slotProps={{ inputLabel: { shrink: true } }}
            />
          );
        }}
      />
      <Box role="status" aria-atomic="true">
        {tickerLoading && <Typography variant="caption">Loading ticker suggestions…</Typography>}
        {tickerError && (
          <Alert role="presentation" severity="warning">
            {tickerError}. You can still enter a symbol.
          </Alert>
        )}
      </Box>
    </Box>
  );
};

export default TickerSearchBar;
