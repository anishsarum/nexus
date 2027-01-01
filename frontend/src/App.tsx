import React from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate } from 'react-router-dom';
import { Box } from '@mui/material';
import TopBar from './components/TopBar';
import SignIn from './pages/sign-in/SignIn';
import SignUp from './pages/sign-up/SignUp';
import Dashboard from './pages/dashboard/Dashboard';
import Portfolio from './pages/portfolio/Portfolio';
import ReplayDemo from './pages/replay/ReplayDemo';
import NextOpenOrders from './pages/next-open/NextOpenOrders';
import SidebarLayout from './components/SidebarLayout';
import MarketingPage from './pages/marketing-page/MarketingPage';
import { AuthProvider, useAuth } from './context/AuthContext';

const AppContent: React.FC = () => {
  const { token, logout } = useAuth();
  const nextOpenMode = import.meta.env.VITE_NEXT_OPEN_PAPER === 'true';
  const [selectedSymbol, setSelectedSymbol] = React.useState<string>('');
  const [watchlistRefreshKey, setWatchlistRefreshKey] = React.useState<number>(0);

  const handleSelectTicker = (symbol: string) => {
    setSelectedSymbol(symbol);
  };

  const handleWatchlistRefresh = () => {
    setWatchlistRefreshKey((k) => k + 1);
  };

  return (
    <Router>
      {!token ? (
        <Routes>
          <Route path="/" element={<MarketingPage />} />
          <Route path="/login" element={<SignIn />} />
          <Route path="/signup" element={<SignUp />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      ) : (
        <>
          <TopBar onLogout={logout} nextOpenMode={nextOpenMode} />
          <SidebarLayout
            token={token}
            onSelectTicker={handleSelectTicker}
            refreshKey={watchlistRefreshKey}
          >
            <Box
              sx={{
                maxWidth: 600,
                px: 2,
                mx: 'auto',
                mt: 4,
                fontFamily: 'sans-serif',
                flex: 1,
                pt: 8, // Add top padding to prevent content from being hidden behind AppBar
              }}
            >
              <Routes>
                <Route
                  path="/portfolio"
                  element={nextOpenMode ? <Navigate to="/next-open" replace /> : <Portfolio />}
                />
                <Route path="/replay" element={<ReplayDemo />} />
                <Route path="/next-open" element={<NextOpenOrders />} />
                <Route
                  path="/dashboard"
                  element={
                    <Dashboard
                      token={token}
                      nextOpenMode={nextOpenMode}
                      symbol={selectedSymbol}
                      onWatchlistRefresh={handleWatchlistRefresh}
                      onSymbolChange={setSelectedSymbol}
                    />
                  }
                />
                <Route path="*" element={<Navigate to="/portfolio" />} />
              </Routes>
            </Box>
          </SidebarLayout>
        </>
      )}
    </Router>
  );
};

import AppTheme from './pages/shared-theme/AppTheme';

const App: React.FC = () => (
  <AppTheme>
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  </AppTheme>
);

export default App;
