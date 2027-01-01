import { useAuth } from '../../../context/AuthContext';
import useDashboardRequest, { isRecord } from './useDashboardRequest';

interface UseStockDataProps {
  symbol: string;
  startDate: string;
  endDate: string;
  validRange: boolean;
}

interface StockPrice {
  price: number | Record<string, number>;
  date: string;
}

interface StockInfo {
  shortName?: string;
  sector?: string;
  industry?: string;
  summary?: string;
}

type HistoryRow = Record<string, string | number | null>;
const finite = (value: unknown) => typeof value === 'number' && Number.isFinite(value);
const isPrice = (value: unknown): value is StockPrice =>
  isRecord(value) &&
  typeof value.date === 'string' &&
  (finite(value.price) ||
    (isRecord(value.price) &&
      Object.values(value.price).length > 0 &&
      Object.values(value.price).every(finite)));
const isInfo = (value: unknown): value is StockInfo =>
  isRecord(value) &&
  ['shortName', 'sector', 'industry', 'summary'].every(
    (key) => value[key] == null || typeof value[key] === 'string'
  );
const isHistory = (value: unknown): value is { history: HistoryRow[] } =>
  isRecord(value) &&
  Array.isArray(value.history) &&
  value.history.every(
    (row) =>
      isRecord(row) &&
      Object.values(row).every((item) => item === null || typeof item === 'string' || finite(item))
  );

export default function useStockData({
  symbol,
  startDate,
  endDate,
  validRange,
}: UseStockDataProps) {
  const { token } = useAuth();
  const base = `/pyapi/api/v1/stock/${encodeURIComponent(symbol)}`;
  const params = new URLSearchParams({ start: startDate, end: endDate });

  const price = useDashboardRequest(symbol ? `${base}/price` : null, isPrice, token);
  const info = useDashboardRequest(symbol ? `${base}/info` : null, isInfo, token);
  const history = useDashboardRequest(
    symbol && validRange ? `${base}/history?${params}` : null,
    isHistory,
    token
  );

  return { price, info, history };
}
