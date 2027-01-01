import React, { useEffect } from 'react';
import { Typography, Box, CircularProgress, Alert } from '@mui/material';
import PortfolioOverview from './components/PortfolioOverview';
import Holdings from './components/Holdings';
import { usePortfolio } from './hooks/usePortfolio';

const Portfolio: React.FC = () => {
  const {
    portfolio,
    loading,
    error,
    sellError,
    sellSuccess,
    sellLoading,
    fetchPortfolio,
    handleSellAll,
  } = usePortfolio();

  useEffect(() => {
    fetchPortfolio();
  }, []);

  return (
    <Box
      component="main"
      sx={{
        maxWidth: 600,
        mx: 'auto',
        mt: 4,
        fontFamily: 'sans-serif',
        flex: 1,
        minWidth: 0,
      }}
    >
      <Typography variant="h4" gutterBottom>
        Portfolio
      </Typography>
      {loading && <CircularProgress />}
      {error && (
        <Alert severity="error" sx={{ mb: 2 }}>
          {error}
        </Alert>
      )}
      <Box role="alert" aria-atomic="true">
        {sellError && (
          <Alert severity="error" role="presentation" sx={{ mb: 2 }}>
            {sellError}
          </Alert>
        )}
      </Box>
      <Box role="status" aria-atomic="true">
        {sellSuccess && (
          <Alert severity="success" role="presentation" sx={{ mb: 2 }}>
            {sellSuccess}
          </Alert>
        )}
      </Box>
      <PortfolioOverview cash={portfolio?.cash ?? undefined} />
      {portfolio && portfolio.holdings && portfolio.holdings.length > 0 && (
        <>
          <Typography variant="body2" color="text.secondary" sx={{ mb: 1 }}>
            Holding values are indicative. Sell All uses the verified close of the latest completed
            exchange session.
          </Typography>
          <Holdings
            holdings={portfolio.holdings}
            valueData={portfolio.valueData}
            onSellAll={handleSellAll}
            sellLoading={sellLoading}
          />
        </>
      )}
      {portfolio && (!portfolio.holdings || portfolio.holdings.length === 0) && (
        <Typography variant="body2" color="text.secondary" sx={{ mb: 2 }}>
          No holdings yet.
        </Typography>
      )}
      <Typography variant="body1">
        Welcome to your portfolio. Here you can view your holdings, transaction history, and make
        trades.
      </Typography>
    </Box>
  );
};

export default Portfolio;
