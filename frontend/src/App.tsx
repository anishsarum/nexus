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
import useWatchlist from './hooks/useWatchlist';
import AppTheme from './pages/shared-theme/AppTheme';

const AuthenticatedApp: React.FC<{ token: string; logout: () => void }> = ({ token, logout }) => {
  const nextOpenMode = import.meta.env.VITE_NEXT_OPEN_PAPER === 'true';
  const [selectedSymbol, setSelectedSymbol] = React.useState<string>('');
  const watchlist = useWatchlist(token);
  const handleSelectTicker = (symbol: string) => setSelectedSymbol(symbol.trim().toUpperCase());

  return (
    <>
      <TopBar onLogout={logout} nextOpenMode={nextOpenMode} />
      <SidebarLayout watchlist={watchlist} onSelectTicker={handleSelectTicker}>
        <Box sx={{ maxWidth: 632, mx: 'auto', px: 2, minWidth: 0 }}>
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
                  watchlist={watchlist}
                  onSymbolChange={handleSelectTicker}
                />
              }
            />
            <Route path="*" element={<Navigate to="/portfolio" />} />
          </Routes>
        </Box>
      </SidebarLayout>
    </>
  );
};

const AppContent: React.FC = () => {
  const { token, logout } = useAuth();
  return (
    <Router>
      {token ? (
        <AuthenticatedApp key={token} token={token} logout={logout} />
      ) : (
        <Routes>
          <Route path="/" element={<MarketingPage />} />
          <Route path="/login" element={<SignIn />} />
          <Route path="/signup" element={<SignUp />} />
          <Route path="*" element={<Navigate to="/" />} />
        </Routes>
      )}
    </Router>
  );
};

const App: React.FC = () => (
  <AppTheme>
    <AuthProvider>
      <AppContent />
    </AuthProvider>
  </AppTheme>
);

export default App;
