import { useState, useEffect } from 'react';
import { useAuth } from '../../../context/AuthContext';

interface UseStockDataProps {
  symbol: string;
  startDate?: string;
  endDate?: string;
}

interface StockPrice {
  [key: string]: any;
}

interface StockInfo {
  [key: string]: any;
}

interface UseStockDataResult {
  price: StockPrice | null;
  info: StockInfo | null;
  history: any[] | null;
  loading: boolean;
  error: string[];
}

export default function useStockData({
  symbol,
  startDate,
  endDate,
}: UseStockDataProps): UseStockDataResult {
  const [price, setPrice] = useState<{ symbol: string; value: StockPrice } | null>(null);
  const [info, setInfo] = useState<StockInfo | null>(null);
  const [history, setHistory] = useState<any[] | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string[]>([]);
  const { token } = useAuth();

  useEffect(() => {
    if (!symbol) return;
    let current = true;
    setLoading(true);
    setError([]);
    setPrice(null);
    setInfo(null);
    setHistory(null);
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const pricePromise = fetch(`/pyapi/api/v1/stock/${symbol}/price`, {
      headers,
    }).then((r) => r.json());
    const infoPromise = fetch(`/pyapi/api/v1/stock/${symbol}/info`, {
      headers,
    }).then((r) => r.json());
    let historyUrl = `/pyapi/api/v1/stock/${symbol}/history`;
    const params: string[] = [];
    if (startDate) params.push(`start=${startDate}`);
    if (endDate) params.push(`end=${endDate}`);
    if (params.length) historyUrl += `?${params.join('&')}`;
    const historyPromise = fetch(historyUrl, { headers }).then((r) => r.json());

    Promise.all([pricePromise, infoPromise, historyPromise])
      .then(([priceResult, infoResult, historyResult]) => {
        if (!current) return;
        const errors: string[] = [];
        if (priceResult.error) errors.push(priceResult.error);
        else setPrice({ symbol, value: priceResult });
        if (infoResult.error) errors.push(infoResult.error);
        else setInfo(infoResult);
        if (historyResult.error) errors.push(historyResult.error);
        else setHistory(historyResult.history);
        if (errors.length) setError(errors);
      })
      .catch(() => {
        if (current) setError(['Failed to fetch data']);
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [symbol, token, startDate, endDate]);

  return { price: price?.symbol === symbol ? price.value : null, info, history, loading, error };
}
