import { useEffect, useRef, useState } from 'react';
import axios from 'axios';

interface Ticker {
  symbol: string;
  name?: string;
}

// The authenticated layout is keyed by token, so list and mutation state are session-scoped.
export default function useWatchlist(token: string) {
  const [tickers, setTickers] = useState<Ticker[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [updating, setUpdating] = useState(false);
  const pending = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    axios
      .get<Ticker[]>('/api/v1/watchlist', {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
        timeout: 8000,
      })
      .then(({ data }) => {
        if (!controller.signal.aborted) setTickers(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoadError(true);
      });
    return () => controller.abort();
  }, [token, attempt]);

  const retry = () => {
    setLoadError(false);
    setAttempt((value) => value + 1);
  };
  const headers = { Authorization: `Bearer ${token}` };
  const options = { headers, timeout: 8000 };

  const mutate = async (send: () => Promise<Ticker[]>) => {
    if (!tickers || pending.current) return false;
    pending.current = true;
    setUpdating(true);
    try {
      setTickers(await send());
      return true;
    } catch (error) {
      // A failed response can follow a committed update. Block further edits until reconciled.
      setTickers(null);
      retry();
      throw error;
    } finally {
      pending.current = false;
      setUpdating(false);
    }
  };

  return {
    tickers: tickers ?? [],
    loading: !tickers && !loadError,
    loadError,
    updating,
    retry,
    add: (symbol: string, name: string) =>
      mutate(async () => {
        // The legacy POST toggles. Check the latest list before issuing an add.
        const { data: latest } = await axios.get<Ticker[]>('/api/v1/watchlist', options);
        if (latest.some((item) => item.symbol === symbol)) return latest;
        const { data } = await axios.post<{ assets: Ticker[] }>(
          '/api/v1/watchlist',
          { symbol, name },
          options
        );
        return data.assets;
      }),
    remove: (symbol: string) =>
      mutate(async () => {
        const { data } = await axios.delete<Ticker[]>(
          `/api/v1/watchlist/${encodeURIComponent(symbol)}`,
          options
        );
        return data;
      }),
  };
}

export type Watchlist = ReturnType<typeof useWatchlist>;
