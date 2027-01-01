import React, { useState } from 'react';
import { Box, IconButton, useMediaQuery, useTheme } from '@mui/material';
import MenuIcon from '@mui/icons-material/Menu';
import WatchlistSidebar from './WatchlistSidebar';

interface SidebarLayoutProps {
  children: ReactNode;
  token: string;
  onSelectTicker: (symbol: string) => void;
  refreshKey: number;
}

const SidebarLayout: React.FC<SidebarLayoutProps> = ({
  children,
  token,
  onSelectTicker,
  refreshKey,
}) => {
  const theme = useTheme();
  const narrow = useMediaQuery(theme.breakpoints.down('md'));
  const [sidebarPreference, setSidebarPreference] = useState<boolean>();
  const sidebarOpen = sidebarPreference ?? !narrow;

  return (
    <Box sx={{ display: 'flex', position: 'relative', height: '100vh', overflow: 'hidden' }}>
      {sidebarOpen && (
        <Box
          sx={{
            minWidth: 220,
            position: { xs: 'absolute', md: 'static' },
            zIndex: { xs: 9, md: 'auto' },
            top: { xs: 56, sm: 64 },
            bottom: 0,
            pt: { xs: 6, md: 0 },
            borderRight: '1px solid #eee',
            bgcolor: '#fafafa',
            overflow: 'auto',
          }}
        >
          <WatchlistSidebar token={token} refreshKey={refreshKey} onSelectTicker={onSelectTicker} />
        </Box>
      )}
      <Box
        sx={{
          flex: 1,
          minWidth: 0,
          position: 'relative',
          height: '100vh',
          overflow: 'auto',
        }}
      >
        <IconButton
          onClick={() => setSidebarPreference(!sidebarOpen)}
          sx={{ position: 'absolute', top: { xs: 58, sm: 66 }, left: 8, zIndex: 10 }}
          aria-expanded={sidebarOpen}
          aria-label={sidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
        >
          <MenuIcon />
        </IconButton>
        <Box sx={{ ml: sidebarOpen ? 0 : 0, mt: 2 }}>{children}</Box>
      </Box>
    </Box>
  );
};

export default SidebarLayout;
import type { ReactNode } from 'react';
