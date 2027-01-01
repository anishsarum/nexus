import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Alert,
  Box,
  Button,
  List,
  ListItem,
  ListItemText,
  Typography,
  IconButton,
  ListItemButton,
} from '@mui/material';
import DeleteIcon from '@mui/icons-material/Delete';
import type { Watchlist } from '../hooks/useWatchlist';

interface WatchlistSidebarProps {
  watchlist: Watchlist;
  onSelectTicker: (symbol: string) => void;
}

const WatchlistSidebar: React.FC<WatchlistSidebarProps> = ({ watchlist, onSelectTicker }) => {
  const [removeError, setRemoveError] = useState('');
  const navigate = useNavigate();
  const { tickers, loading, loadError, updating, remove, retry } = watchlist;

  const handleDelete = async (symbol: string) => {
    setRemoveError('');
    try {
      await remove(symbol);
    } catch {
      setRemoveError(`Could not remove ${symbol} from the watchlist.`);
    }
  };

  return (
    <Box sx={{ p: 2, overflowWrap: 'anywhere' }}>
      <Typography variant="h6" component="h2" gutterBottom>
        Watchlist
      </Typography>
      <Box role="status" aria-atomic="true">
        {loading && <Typography>Loading watchlist…</Typography>}
        {(loadError || removeError) && (
          <Alert role="presentation" severity="error">
            {loadError ? 'Could not load the watchlist.' : removeError}
          </Alert>
        )}
      </Box>
      {loadError && <Button onClick={retry}>Retry watchlist</Button>}
      {!loading &&
        !loadError &&
        (tickers.length === 0 ? (
          <Typography>No tickers subscribed.</Typography>
        ) : (
          <List disablePadding>
            {tickers.map((ticker) => (
              <ListItem
                key={ticker.symbol}
                disablePadding
                secondaryAction={
                  <IconButton
                    edge="end"
                    aria-label={`Remove ${ticker.symbol} from watchlist`}
                    disabled={updating}
                    onClick={() => void handleDelete(ticker.symbol)}
                  >
                    <DeleteIcon />
                  </IconButton>
                }
              >
                <ListItemButton
                  onClick={() => {
                    navigate('/dashboard');
                    onSelectTicker(ticker.symbol);
                  }}
                >
                  <ListItemText primary={ticker.symbol} secondary={ticker.name} />
                </ListItemButton>
              </ListItem>
            ))}
          </List>
        ))}
    </Box>
  );
};

export default WatchlistSidebar;
