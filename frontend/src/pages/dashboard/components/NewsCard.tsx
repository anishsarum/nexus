import React from 'react';
import { Card, CardContent, Typography, List, ListItem, ListItemText } from '@mui/material';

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

interface NewsCardProps {
  news: NewsItem[];
}

const NewsCard: React.FC<NewsCardProps> = ({ news }) => {
  return (
    <Card sx={{ mb: 2 }}>
      <CardContent>
        <Typography variant="h6" gutterBottom>
          Recent News & Sentiment
        </Typography>
        {news.length > 0 ? (
          <List>
            {news.map((item, idx) => (
              <ListItem
                key={idx}
                alignItems="flex-start"
                sx={{ flexWrap: 'wrap', columnGap: 2, px: { xs: 0, sm: 2 } }}
              >
                <ListItemText
                  sx={{ minWidth: 0, flexBasis: 'min(100%, 12rem)' }}
                  primary={
                    <a href={item.url} target="_blank" rel="noopener noreferrer">
                      {item.headline}
                    </a>
                  }
                  secondary={`${item.source} | ${new Date(item.datetime * 1000).toLocaleDateString()}`}
                />
                <Typography
                  variant="body2"
                  sx={{ my: 0.75 }}
                  color={
                    item.finbert_sentiment.sentiment === 'positive'
                      ? 'success.main'
                      : item.finbert_sentiment.sentiment === 'negative'
                        ? 'error.main'
                        : 'text.secondary'
                  }
                >
                  {item.finbert_sentiment.sentiment.charAt(0).toUpperCase() +
                    item.finbert_sentiment.sentiment.slice(1)}
                </Typography>
              </ListItem>
            ))}
          </List>
        ) : (
          <Typography>No news available.</Typography>
        )}
      </CardContent>
    </Card>
  );
};

export default NewsCard;
