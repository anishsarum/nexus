import useDashboardRequest, { isRecord } from './useDashboardRequest';

interface NewsItem {
  headline: string;
  datetime: number;
  source: string;
  url: string;
  finbert_sentiment: {
    sentiment: string;
    scores: {
      negative: number;
      neutral: number;
      positive: number;
    };
  };
}

interface OverallSentiment {
  label: string;
  scores: {
    negative: number;
    neutral: number;
    positive: number;
  };
}

interface SemanticAnalysisResult {
  recent_news: NewsItem[];
  overall_sentiment: OverallSentiment | null;
}

const hasScores = (value: unknown) =>
  isRecord(value) &&
  ['negative', 'neutral', 'positive'].every(
    (key) => typeof value[key] === 'number' && Number.isFinite(value[key])
  );
const isNewsItem = (item: unknown) =>
  isRecord(item) &&
  typeof item.headline === 'string' &&
  typeof item.source === 'string' &&
  typeof item.url === 'string' &&
  typeof item.datetime === 'number' &&
  isRecord(item.finbert_sentiment) &&
  typeof item.finbert_sentiment.sentiment === 'string' &&
  hasScores(item.finbert_sentiment.scores);
const isSemanticAnalysis = (value: unknown): value is SemanticAnalysisResult => {
  if (!isRecord(value) || !Array.isArray(value.recent_news) || !value.recent_news.every(isNewsItem))
    return false;
  const overall = value.overall_sentiment;
  return (
    overall === null ||
    (isRecord(overall) && typeof overall.label === 'string' && hasScores(overall.scores))
  );
};

const useSemanticAnalysis = (
  symbol: string,
  recentCount: number = 5,
  overallCount: number = 20
) => {
  const params = new URLSearchParams({
    symbol,
    recent_count: String(recentCount),
    overall_count: String(overallCount),
  });
  return useDashboardRequest(
    symbol ? `/pyapi/api/semantic-analysis?${params}` : null,
    isSemanticAnalysis
  );
};

export default useSemanticAnalysis;
