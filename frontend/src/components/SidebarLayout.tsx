import React, { useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Box, IconButton, useMediaQuery, useTheme } from '@mui/material';
import MenuIcon from '@mui/icons-material/Menu';
import WatchlistSidebar from './WatchlistSidebar';
import type { Watchlist } from '../hooks/useWatchlist';

interface SidebarLayoutProps {
  children: ReactNode;
  watchlist: Watchlist;
  onSelectTicker: (symbol: string) => void;
}

const SidebarLayout: React.FC<SidebarLayoutProps> = ({ children, watchlist, onSelectTicker }) => {
  const theme = useTheme();
  const compact = useMediaQuery(theme.breakpoints.down('md'));
  const [sidebarOverride, setSidebarOverride] = useState<boolean | null>(null);
  const sidebarOpen = sidebarOverride ?? !compact;
  const sidebarId = useId();
  const contentRef = useRef<InstanceType<typeof globalThis.HTMLDivElement>>(null);

  const selectTicker = (symbol: string) => {
    onSelectTicker(symbol);
    if (compact) {
      setSidebarOverride(false);
      contentRef.current?.focus();
    }
  };

  return (
    <Box sx={{ minHeight: '100dvh', bgcolor: 'background.default', color: 'text.primary' }}>
      <IconButton
        onClick={() => setSidebarOverride(!sidebarOpen)}
        sx={{ m: 1 }}
        aria-label={sidebarOpen ? 'Hide watchlist' : 'Show watchlist'}
        aria-expanded={sidebarOpen}
        aria-controls={sidebarId}
      >
        <MenuIcon />
      </IconButton>
      <Box sx={{ display: { xs: 'block', md: 'flex' }, alignItems: 'stretch' }}>
        <Box
          id={sidebarId}
          component="aside"
          aria-label="Watchlist"
          hidden={!sidebarOpen}
          sx={{
            width: { md: 240 },
            flexShrink: 0,
            borderRight: { md: 1 },
            borderBottom: { xs: 1, md: 0 },
            borderColor: 'divider',
            bgcolor: 'background.paper',
          }}
        >
          {sidebarOpen && <WatchlistSidebar watchlist={watchlist} onSelectTicker={selectTicker} />}
        </Box>
        <Box ref={contentRef} tabIndex={-1} sx={{ flex: 1, minWidth: 0, py: 2 }}>
          {children}
        </Box>
      </Box>
    </Box>
  );
};

export default SidebarLayout;
