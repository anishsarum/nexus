import { useEffect, useMemo, useState } from 'react';

type RequestState<T> =
  | { status: 'idle' | 'loading' }
  | { status: 'success'; data: T }
  | { status: 'error'; error: string | null };

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

export default function useDashboardRequest<T>(
  url: string | null,
  validate: (value: unknown) => value is T,
  token?: string
): RequestState<T> {
  const request = useMemo(() => (url ? { url, token } : null), [url, token]);
  const [result, setResult] = useState<{
    request: NonNullable<typeof request>;
    state: RequestState<T>;
  }>();

  useEffect(() => {
    if (!request) return;
    const controller = new AbortController();
    const { url, token } = request;
    const finish = (state: RequestState<T>) => {
      if (!controller.signal.aborted) setResult({ request, state });
    };

    fetch(url, {
      signal: controller.signal,
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then(async (response) => {
        const data: unknown = await response.json();
        const error = isRecord(data) && typeof data.error === 'string' ? data.error : null;
        if (!response.ok || error) finish({ status: 'error', error });
        else if (validate(data)) finish({ status: 'success', data });
        else finish({ status: 'error', error: 'Unexpected data format' });
      })
      .catch(() => finish({ status: 'error', error: null }));

    return () => controller.abort();
  }, [request, validate]);

  // Hide the previous selection immediately, even before effect cleanup runs.
  if (!request) return { status: 'idle' };
  return result?.request === request ? result.state : { status: 'loading' };
}
