# Trading Platform (MERN + FastAPI)

## Project Overview
A full-stack trading platform for virtual stock trading, analytics, and financial news sentiment analysis. Built with MongoDB, Express, React (Vite), Node.js (TypeScript), and FastAPI (Python).

## Live Demo
- Production: [https://trading.anishsarum.dev](https://trading.anishsarum.dev)

## Features
- User authentication (JWT, bcrypt password hashing)
- Responsive Material UI dashboard (watchlist, portfolio, price, info, charts)
- Add/remove stocks to watchlist
- View historical price charts
- Virtual trading (buy/sell)
- Semantic analysis of financial news using [distilroberta-finetuned-financial-news-sentiment-analysis](https://huggingface.co/mrm8488/distilroberta-finetuned-financial-news-sentiment-analysis)
- Modular code for strategy builder, analytics, and real-time updates

## Tech Stack
- Frontend: React (Vite, TypeScript, Material UI)
- Backend: Node.js (Express, TypeScript)
- Python API: FastAPI (semantic analysis, strategies)
- Database: MongoDB
- Caching: Redis
- Containerization: Docker Compose

## Architecture & Infrastructure
- All services run in Docker (dev & prod)
- Hot-reloading in development via mounted code
- API routes: `/api/v1/*` (Node), `/pyapi/api/v1/*` (Python)
- Production deployment: Google Cloud Compute Engine, nginx reverse proxy, Let's Encrypt SSL

## Security Practices
- Passwords hashed with bcrypt
- JWT authentication
- Secrets managed via environment variables

## API Routes
- Node backend: `/api/v1/auth`, `/api/v1/portfolio`, `/api/v1/watchlist`, etc.
- Python backend: `/pyapi/api/v1/stock`, `/pyapi/api/v1/portfolio/value`, etc.

## Semantic Analysis
- News fetched from Finnhub
- Sentiment classified using [distilroberta-finetuned-financial-news-sentiment-analysis](https://huggingface.co/mrm8488/distilroberta-finetuned-financial-news-sentiment-analysis)
- Extensible API for news count and sentiment window

## Setup & Usage

### Development
Set `JWT_SECRET` to a new random value in your shell for the regular app.
For example, generate one locally with
`node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"`.
The backend refuses to start without it. Then run with hot reload:

```sh
docker compose up --build
```

This uses both `docker-compose.yml` and `docker-compose.override.yml` for development settings.
The Node backend runs from its built image so a clean checkout does not need a
host `backend/dist`. Rebuild the backend with `docker compose up --build backend`
after Node source changes.

#### Local Build Script (for non-override Docker Compose)
If you are running Docker Compose without the override file, you should build the frontend and backend locally first:

```sh
./build-all.sh
```

This script will build both the frontend and backend before starting Docker Compose. Make sure to run it from the project root.

For the Python backend, add your Finnhub API key to `backend/python/.env` (which is gitignored):

```sh
FINNHUB_API_KEY=your_finnhub_api_key_here
```

### Delayed next-open paper orders

The opt-in [next-open pilot](docs/next-open-paper-orders.md) queues AAPL paper
orders, observes Alpaca's eligible Nasdaq opening price later, and records
simulated fills in an isolated account. It never places a brokerage order.

### Keyless interview demo

Run the [interview demo](docs/interview-demo.md) from a clean checkout to see
fixture-backed manual trades and a deterministic strategy replay. No provider
credentials, application deployment, or browser are needed.

### Backend tests

Use Node.js 22 (with npm) and a running local Docker Engine or Docker Desktop with
Docker Compose v2.20 or newer. From the repository root, run the same commands as CI:

```sh
cd backend
npm ci
npm test
```

- `npm run test:unit` checks trade arithmetic, quote parsing, and replay with fixed inputs.
- `npm run test:api` exercises watchlist authentication and paper-trade endpoints
  with fake dependencies. These two suites do not require Docker.
- `npm run test:mongo` starts a disposable MongoDB 8.0 replica set and checks
  persistence, rollback, idempotency, concurrent orders, and the authenticated
  buy/sell flow with a fake market-data response. Each run gets its own Compose
  project and an automatically assigned loopback port.

No application stack, market provider, secrets, or production MongoDB URI is
needed. The tests close their server and database connections and remove the
test container, network, and volumes when finished, including after test
failures. If the run is forcibly interrupted, use the Compose project name
reported by the Mongo test to clean up from `backend/`:

```sh
docker compose -f test/compose.mongo.yml -p "<reported-project-name>" down --volumes
```

The quote endpoint has a separate fixture suite (Python 3.10, no Yahoo calls or
model downloads). Run it in a Python virtual environment:

```sh
cd backend/python
python -m pip install -r requirements-market-data.txt pytest==8.4.2
python -m pytest -q tests/test_trading_quote.py
```

The separate [close-ingestion tests](docs/execution-feed.md#repeat-safe-close-ingestion-nexus-24)
verify repeat imports against disposable MongoDB. They do not start the app or
contact a market provider.

### Paper trading cutover

**Do not cut over a running deployment yet.** The code fails closed without an
operator-provisioned, verified [execution feed](docs/execution-feed.md). No live
feed is included. Fixture-driven tests don't establish live feed availability.

Paper trading starts with **$100,000 per account** in `paper_portfolios_v1`; it
writes fills and rejected order outcomes to `paper_order_outcomes_v1`. Existing
paper portfolios are neither migrated nor deleted. Users and watchlists keep
using their existing collections. Do not remove the Mongo volume when upgrading.

The buy/sell endpoints accept `{orderId, symbol, quantity}` and select the daily
close of the latest completed regular session for supported NYSE/Nasdaq USD
equities only if the trusted feed identifies it as final and the share basis
matches. The browser price is not used. An open position whose share basis has
changed (or is unknown) is blocked, not silently adjusted.
Retry an unconfirmed request with the same order ID and intent; after a terminal
outcome, a new attempt needs a new ID.

Deploy the frontend and both APIs together. The Node backend requires a MongoDB
replica set (or mongos) and `MARKET_DATA_URL` pointing to FastAPI. Compose
initializes a single-node replica set and keeps the existing `mongo-data`
volume. Back up existing data and verify the Mongo server version before changing
an existing deployment. If connecting from the host, use `directConnection=true`
with the published loopback port; `mongo` is resolvable inside Compose only.

### Deterministic replay demo

In the signed-in app, open **Replay** and select **Run demo** to see the decision
reasons, next-session fill, and final sandbox portfolio. The UI and CLI use the
same synthetic scenario. To run the CLI from the repository root with Node.js 22
and backend dependencies installed:

```sh
npm --prefix backend run replay:demo
```

The command prints the strategy version and config, each decision with its
reason and evidence, any fill or non-fill, and the final sandbox portfolio.
The synthetic `NXS` fixture demonstrates a February 6 close-based buy decision:
news that arrived after the close is excluded, and the order fills the next
session at the $104.50 open, not the $103 decision close. Running the same
fixture twice yields identical output. The demo needs no database, live data,
model downloads, or scheduler and cannot modify a manual paper portfolio.

### Production
Serve the frontend and APIs behind one origin. The static frontend container
does not proxy API requests: configure the reverse proxy to forward `/api` to
Node and `/pyapi` to FastAPI with the `/pyapi` prefix removed.

Run with production settings only:

```sh
docker compose -f docker-compose.yml up --build -d
```

## Access
- Frontend: [http://localhost:3000](http://localhost:3000)
- Backend: [http://localhost:5001/api/v1](http://localhost:5001/api/v1)
- Python API: [http://localhost:8000/pyapi/api/v1](http://localhost:8000/pyapi/api/v1)
- Production Website: [https://trading.anishsarum.dev](https://trading.anishsarum.dev)

## Environment Variables
Use `.env.production` and `.env.development` files in each service directory for environment-specific configuration. Docker Compose and the override file will set the correct variables for each environment.

---
