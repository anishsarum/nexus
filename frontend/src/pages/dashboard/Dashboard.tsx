import React, { useState } from 'react';
import PriceCard from './components/PriceCard';
import InfoCard from './components/InfoCard';
import HistoryChart from './components/HistoryChart';
import TradeForm from './components/TradeForm';
import { Box, Typography, Alert } from '@mui/material';
import useSemanticAnalysis from './hooks/useSemanticAnalysis';
import useStockData from './hooks/useStockData';
import TickerSearchBar from './components/TickerSearchBar';
import DateRangePicker from './components/DateRangePicker';
import useTickerList from './hooks/useTickerList';
import NewsCard from './components/NewsCard';
import OverallSignalCard from './components/OverallSignalCard';
import type { Watchlist } from '../../hooks/useWatchlist';

interface DashboardProps {
  token: string;
  nextOpenMode: boolean;
  symbol: string;
  watchlist: Watchlist;
  onSymbolChange: (symbol: string) => void;
}

function DataStatus({
  label,
  status,
  error,
}: {
  label: string;
  status: string;
  error?: string | null;
}) {
  return (
    <Box role="status" aria-atomic="true" sx={{ '&:not(:empty)': { mb: 2 } }}>
      {status === 'loading' && <Typography>Loading {label}…</Typography>}
      {status === 'error' && (
        <Alert role="presentation" severity="error">
          Could not load {label}
          {error ? `: ${error}` : '.'}
        </Alert>
      )}
    </Box>
  );
}

const Dashboard: React.FC<DashboardProps> = ({
  token,
  nextOpenMode,
  symbol,
  watchlist,
  onSymbolChange,
}) => {
  const [showJson, setShowJson] = useState(false);
  const [startDate, setStartDate] = useState(() => {
    const date = new Date();
    date.setUTCDate(date.getUTCDate() - 30);
    return date.toISOString().slice(0, 10);
  });
  const [endDate, setEndDate] = useState(() => new Date().toISOString().slice(0, 10));
  const validRange = Boolean(startDate && endDate && startDate < endDate);
  const rangeError =
    !startDate || !endDate
      ? 'Enter a start date and an end date.'
      : !validRange
        ? 'End date must be after the start date.'
        : '';

  const { price, info, history } = useStockData({ symbol, startDate, endDate, validRange });
  const { tickerList, tickerLoading, tickerError } = useTickerList();
  const semantic = useSemanticAnalysis(symbol);
  const [tickerDraft, setTickerDraft] = useState({ symbol, value: symbol });
  const inputValue = tickerDraft.symbol === symbol ? tickerDraft.value : symbol;
  const tickerConfirmed = inputValue.trim().toUpperCase() === symbol;

  return (
    <Box
      component="main"
      aria-labelledby="dashboard-heading"
      sx={{ minWidth: 0, overflowWrap: 'anywhere' }}
    >
      <Typography id="dashboard-heading" component="h1" variant="h4" sx={{ mb: 2 }}>
        Market Dashboard
      </Typography>
      <Box
        sx={{
          mb: 2,
          display: 'grid',
          gap: 2,
          gridTemplateColumns: { xs: 'minmax(0, 1fr)', md: 'minmax(0, 1fr) auto' },
        }}
      >
        <TickerSearchBar
          tickerList={tickerList}
          tickerLoading={tickerLoading}
          tickerError={tickerError}
          symbol={symbol}
          inputValue={inputValue}
          onInputChange={(value) => setTickerDraft({ symbol, value })}
          onSymbolChange={onSymbolChange}
        />
        <DateRangePicker
          startDate={startDate}
          endDate={endDate}
          setStartDate={setStartDate}
          setEndDate={setEndDate}
          error={rangeError}
        />
      </Box>
      {!symbol && (
        <Typography>Select a ticker from the watchlist or enter a stock symbol.</Typography>
      )}
      <DataStatus label={`current price for ${symbol}`} {...price} />
      {price.status === 'success' && <PriceCard price={price.data} />}
      <DataStatus label={`company information for ${symbol}`} {...info} />
      {info.status === 'success' && (
        <InfoCard key={`info:${symbol}`} info={info.data} symbol={symbol} watchlist={watchlist} />
      )}
      <DataStatus label={`news and sentiment for ${symbol}`} {...semantic} />
      {semantic.status === 'success' && (
        <>
          <NewsCard news={semantic.data.recent_news ?? []} />
          <OverallSignalCard overallSentiment={semantic.data.overall_sentiment ?? null} />
        </>
      )}
      {symbol && !nextOpenMode && !tickerConfirmed && (
        <Typography role="status" sx={{ mb: 2 }}>
          Select or confirm the ticker before placing an order.
        </Typography>
      )}
      {symbol && !nextOpenMode && tickerConfirmed && (
        <TradeForm
          key={`trade:${symbol}`}
          symbol={symbol}
          token={token}
          displayPrice={
            price.status === 'success'
              ? ((typeof price.data.price === 'object'
                  ? Object.values(price.data.price)[0]
                  : price.data.price) ?? null)
              : null
          }
        />
      )}
      <DataStatus label={`historical prices for ${symbol}`} {...history} />
      {history.status === 'success' &&
        (history.data.history.length ? (
          <HistoryChart
            history={history.data.history}
            symbol={symbol}
            showJson={showJson}
            setShowJson={setShowJson}
          />
        ) : (
          <Typography>No historical prices for {symbol} in this date range.</Typography>
        ))}
    </Box>
  );
};

export default Dashboard;
