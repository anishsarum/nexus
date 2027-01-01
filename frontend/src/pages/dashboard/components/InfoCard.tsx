import React from 'react';
import { Card, CardContent, Typography, Box } from '@mui/material';
import AddToWatchlistButton from './AddToWatchlistButton';
import type { Watchlist } from '../../../hooks/useWatchlist';

interface Info {
  shortName?: string;
  sector?: string;
  industry?: string;
  summary?: string;
}

interface InfoCardProps {
  info: Info | null;
  symbol: string;
  watchlist: Watchlist;
}

const InfoCard: React.FC<InfoCardProps> = ({ info, symbol, watchlist }) => {
  if (!info) return null;
  return (
    <Card sx={{ mb: 2 }}>
      <CardContent>
        <Box
          sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}
        >
          <Typography variant="h6" sx={{ minWidth: 0 }}>
            {info.shortName || symbol.toUpperCase()}
          </Typography>
          <AddToWatchlistButton
            watchlist={watchlist}
            symbol={symbol}
            name={info.shortName || symbol}
          />
        </Box>
        <Typography variant="body2">Sector: {info.sector || 'N/A'}</Typography>
        <Typography variant="body2">Industry: {info.industry || 'N/A'}</Typography>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
          {info.summary}
        </Typography>
      </CardContent>
    </Card>
  );
};

export default InfoCard;
