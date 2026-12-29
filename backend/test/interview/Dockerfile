FROM python:3.10-slim
WORKDIR /app
RUN pip install --no-cache-dir \
    fastapi==0.116.1 httpx==0.28.1 pandas-market-calendars==5.4.0 \
    uvicorn==0.35.0 pymongo==4.13.2 redis==6.2.0
COPY quote_app.py .
CMD ["uvicorn", "quote_app:app", "--host", "0.0.0.0", "--port", "8000"]
