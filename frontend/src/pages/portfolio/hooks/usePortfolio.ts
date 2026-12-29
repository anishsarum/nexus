import { useRef, useState } from 'react';
import { useAuth } from '../../../context/AuthContext';
import axios from 'axios';
import { formatOrderFill, submitOrder } from '../orders';
import type { Holding } from '../orders';

export type { Holding } from '../orders';

export interface ValueData {
  symbol: string;
  change_pct?: number;
  value?: number;
  timestamp?: number | string;
}

export interface PortfolioData {
  cash?: number;
  holdings?: Holding[];
  valueData?: {
    assets?: ValueData[];
  };
}

export function usePortfolio() {
  const [portfolio, setPortfolio] = useState<PortfolioData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string>('');
  const [sellError, setSellError] = useState<string>('');
  const [sellSuccess, setSellSuccess] = useState<string>('');
  const [sellLoading, setSellLoading] = useState<boolean>(false);
  const selling = useRef(false);
  const { token } = useAuth();

  const refreshValuation = async (data: PortfolioData) => {
    if (!data.holdings?.length) return;
    try {
      const symbols = data.holdings.map((h) => h.symbol).join(',');
      const quantities = data.holdings.map((h) => h.quantity).join(',');
      const avgPrices = data.holdings.map((h) => h.avgPrice).join(',');
      const pythonApiUrl = (window as any).REACT_APP_PYTHON_API_URL || '/pyapi';
      const valueRes = await axios.get(`${pythonApiUrl}/api/portfolio/value`, {
        params: { symbols, quantities, avgPrices },
      });
      setPortfolio((prev) => (prev === data ? { ...prev, valueData: valueRes.data } : prev));
    } catch {
      // Cash and holdings stay usable when the indicative valuation is unavailable.
    }
  };

  const fetchPortfolio = async () => {
    setLoading(true);
    setError('');
    try {
      const res = await axios.get<PortfolioData>(`/api/v1/portfolio`, {
        headers: { Authorization: token ? `Bearer ${token}` : '' },
      });
      setPortfolio(res.data);
      void refreshValuation(res.data);
    } catch (err: any) {
      setPortfolio(null);
      setError(err.response?.data?.error || 'Failed to fetch portfolio');
    } finally {
      setLoading(false);
    }
  };

  const handleSellAll = async (holding: Holding) => {
    if (selling.current) return;
    selling.current = true;
    setSellError('');
    setSellSuccess('');
    setSellLoading(true);
    try {
      const result = await submitOrder(token, 'sell', holding.symbol, holding.quantity);
      setSellSuccess(formatOrderFill(result.fill));
      // A replay can include an old snapshot; fetch current holdings before enabling Sell All.
      await fetchPortfolio();
    } catch (err) {
      setSellError(err instanceof Error ? err.message : 'Failed to sell');
    } finally {
      selling.current = false;
      setSellLoading(false);
    }
  };

  return {
    portfolio,
    loading,
    error,
    sellError,
    sellSuccess,
    sellLoading,
    fetchPortfolio,
    handleSellAll,
  };
}
