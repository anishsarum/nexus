import React from 'react';
import { AppBar, Toolbar, Button, Typography, Box } from '@mui/material';
import { Link, NavLink } from 'react-router-dom';

interface TopBarProps {
  onLogout: () => void;
  nextOpenMode: boolean;
}

const TopBar: React.FC<TopBarProps> = ({ onLogout, nextOpenMode }) => (
  <AppBar position="sticky" color="default" elevation={1}>
    <Toolbar sx={{ flexWrap: 'wrap', gap: 1, py: 1 }}>
      <Typography variant="h6" sx={{ flexGrow: 1 }}>
        Trading Platform
      </Typography>
      <Box
        component="nav"
        aria-label="Trading platform"
        sx={{ display: 'flex', flexWrap: 'wrap', gap: { xs: 0.5, sm: 1 } }}
      >
        {!nextOpenMode && (
          <Button component={Link} to="/portfolio" color="primary">
            Portfolio
          </Button>
        )}
        <Button component={Link} to="/dashboard" color="primary">
          Dashboard
        </Button>
        <Button component={NavLink} to="/replay" color="primary">
          Replay
        </Button>
        <Button component={NavLink} to="/next-open" color="primary">
          Next-open
        </Button>
        <Button onClick={onLogout} color="secondary" variant="outlined">
          Logout
        </Button>
      </Box>
    </Toolbar>
  </AppBar>
);

export default TopBar;
