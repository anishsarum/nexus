import React, { useState } from 'react';
import { Alert, Box, IconButton, Tooltip, Snackbar } from '@mui/material';
import BookmarkAddIcon from '@mui/icons-material/BookmarkAdd';
import DeleteIcon from '@mui/icons-material/Delete';
import type { Watchlist } from '../../../hooks/useWatchlist';

interface AddToWatchlistButtonProps {
  symbol: string;
  name: string;
  watchlist: Watchlist;
}

const AddToWatchlistButton: React.FC<AddToWatchlistButtonProps> = ({ symbol, name, watchlist }) => {
  const [notice, setNotice] = useState<{ message: string; error: boolean } | null>(null);
  const subscribed = watchlist.tickers.some((item) => item.symbol === symbol);
  const label = subscribed ? 'Unsubscribe from Watchlist' : 'Add to Watchlist';

  const handleToggle = async () => {
    setNotice(null);
    try {
      const updated = subscribed
        ? await watchlist.remove(symbol)
        : await watchlist.add(symbol, name);
      if (updated) {
        setNotice({
          message: subscribed ? 'Removed from Watchlist' : 'Added to Watchlist',
          error: false,
        });
      }
    } catch {
      setNotice({ message: `Could not update the watchlist for ${symbol}.`, error: true });
    }
  };

  return (
    <>
      <Tooltip title={watchlist.loadError ? 'Watchlist unavailable' : label}>
        <span>
          <IconButton
            aria-label={label}
            onClick={() => void handleToggle()}
            disabled={watchlist.loading || watchlist.loadError || watchlist.updating}
          >
            {subscribed ? <DeleteIcon /> : <BookmarkAddIcon />}
          </IconButton>
        </span>
      </Tooltip>
      <Box role="status" aria-atomic="true" sx={{ position: 'absolute' }}>
        {notice && (
          <Snackbar
            open
            autoHideDuration={notice.error ? null : 2000}
            onClose={() => setNotice(null)}
            anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
          >
            <Alert
              severity={notice.error ? 'error' : 'success'}
              role="presentation"
              onClose={() => setNotice(null)}
            >
              {notice.message}
            </Alert>
          </Snackbar>
        )}
      </Box>
    </>
  );
};

export default AddToWatchlistButton;
