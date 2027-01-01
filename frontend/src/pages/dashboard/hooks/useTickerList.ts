import useDashboardRequest, { isRecord } from './useDashboardRequest';

const isTickerList = (value: unknown): value is { symbol: string }[] =>
  Array.isArray(value) && value.every((item) => isRecord(item) && typeof item.symbol === 'string');

export default function useTickerList() {
  const request = useDashboardRequest('/pyapi/api/tickers', isTickerList);
  const tickers = request.status === 'success' ? request.data : null;

  return {
    tickerList: tickers?.map(({ symbol }) => symbol) ?? [],
    tickerLoading: request.status === 'loading',
    tickerError:
      request.status === 'error' || (request.status === 'success' && !tickers)
        ? 'Could not load ticker suggestions'
        : null,
  };
}
