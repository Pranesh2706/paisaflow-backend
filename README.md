# PaisaFlow API

The backend for the [PaisaFlow mobile app](https://github.com/Pranesh2706/paisaflow-mobile), a personal finance
and expense tracker for India. It handles login, all money data (transactions, budgets, goals and recurring
payments), AI bill scanning and AI spending insights.

**Stack:** Node.js · Express 5 · PostgreSQL · JWT · bcrypt · Google Gemini · Tesseract OCR · hosted on Railway

## Features

- **Login and accounts:** sign up and log in with email and password, using JWT tokens (7 days)
- **Finance API:** create, read, update and delete for transactions, categories, budgets, goals and recurring payments, plus profile and settings
- **Bill scanning:** upload a photo of a bill to get the amount, date, shop, items and a suggested category. Gemini reads it first; if Gemini is busy, a backup model and then on-server OCR take over.
- **AI insights and chat:** spending tips and answers to questions, based only on the user's own data
- **Sets itself up:** creates all database tables on first start, so there's no SQL to run by hand
- **Ready for Railway:** health check, graceful shutdown on redeploy, SSL for the database

## Security

- Passwords are hashed with **bcrypt**: 8–72 characters, same rule for sign-up and password change
- **Rate limits:** login (10 failed tries per 15 minutes per IP), sign-up (5 per hour), password change (5 per 15 minutes), AI (per user per minute)
- **Changing the password logs out every other device.** The device that made the change gets a new token.
- Every SQL query is **parameterised** and limited to the logged-in user's own data
- **CORS** only allows the web addresses in `CLIENT_URL` (the mobile app needs no CORS)
- Uploads are limited by size and file type
- "Today" and "this month" are calculated in **Indian time (IST)**, not the server's UTC

## API

All routes start with `/api`. Every route except `health`, `register` and `login` needs the header
`Authorization: Bearer <token>`.

| Method | Route | What it does |
|---|---|---|
| GET | `/health` | Server and database status (used by Railway) |
| POST | `/auth/register` | Create an account → `{ token, user }` |
| POST | `/auth/login` | Log in → `{ token, user }` |
| GET | `/auth/me` | The logged-in user |
| GET | `/finance/bootstrap` | Everything the app needs in one call: all lists, profile and settings |
| GET / POST | `/finance/{collection}` | List or add items |
| PUT / DELETE | `/finance/{collection}/:id` | Update or delete one item |
| PUT | `/finance/profile` | Update name, phone, occupation, city and monthly income |
| PUT | `/finance/settings` | Update app settings |
| PUT | `/finance/password` | Change password → `{ token }` (new token for this device) |
| DELETE | `/finance/reset` | Delete all of the user's finance data and restore the default categories |
| POST | `/scan` | Bill photo (`multipart/form-data`, field `image`) → extracted expense |
| GET | `/ai/status` | Whether AI is on, and which model |
| GET | `/ai/insights` | AI spending insights (cached for 6 hours if the data hasn't changed) |
| POST | `/ai/chat` | Ask the AI a question about your money |

`{collection}` is one of: `transactions`, `categories`, `budgets`, `goals`, `recurring`.

`/transactions` (without `/finance`) is the first version of the transactions API. It's kept only for old app builds.

## Run it locally

You need **Node.js 20+** and **PostgreSQL**.

```bash
git clone https://github.com/Pranesh2706/paisaflow-backend.git
cd paisaflow-backend
npm install
cp .env.example .env
createdb paisaflow
```

Edit `.env`:

```env
NODE_ENV=development
PORT=5000
DATABASE_URL=postgres://postgres:yourpassword@localhost:5432/paisaflow
JWT_SECRET=paste-a-long-random-string-here
GEMINI_API_KEY=          # optional: free key from https://aistudio.google.com/apikey
```

Generate a JWT secret with:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

Then start the server:

```bash
npm run dev
```

Open http://localhost:5000/api/health. You should see `"status": "ok"`.
When you run the [mobile app](https://github.com/Pranesh2706/paisaflow-mobile) on the same Wi-Fi, it finds this server automatically.

## Environment variables

| Variable | Required | What it does |
|---|---|---|
| `DATABASE_URL` | yes (or `DB_HOST`, `DB_USER`, …) | PostgreSQL connection |
| `JWT_SECRET` | yes | Signs login tokens; keep it secret |
| `JWT_EXPIRES_IN` | no (default `7d`) | How long a login lasts |
| `NODE_ENV` | no | `production` on Railway, `development` locally |
| `CLIENT_URL` | only for browser apps | Allowed web addresses (comma-separated) |
| `GEMINI_API_KEY` | no | Turns on AI bill scanning, insights and chat |
| `GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL` | no | Choose the Gemini models |
| `ENABLE_OCR` | no | `true`/`false`: OCR fallback for bill scans (needs about 500 MB RAM) |
| `DB_SSL` | no | `auto` (default), `false`, `no-verify` or `true` |

See `.env.example` for every option.

## Deploy on Railway

1. Create a project with a **PostgreSQL** service and a service from this repo. `railway.json` is already set up.
2. In the API service's **Variables**, set:
   - `DATABASE_URL=${{Postgres.DATABASE_URL}}`
   - `JWT_SECRET` (a long random string)
   - `NODE_ENV=production`
   - `GEMINI_API_KEY` (optional)
3. Push to `main`. Railway deploys automatically and checks `/api/health` before switching traffic.

## Project structure

```
├── server.js              App setup, CORS, health check, routes, shutdown
├── config/                Database connection, core tables
├── middleware/            Login check (protect), rate limits
├── controllers/           Register, login, legacy transactions
├── routes/
│   ├── finance.js         Main finance API
│   ├── scan.js            Bill scanning
│   └── ai.js              AI insights and chat
├── finance/               Database schema, Gemini client, OCR bill parser
├── utils/                 Indian-time dates, password rules, tokens
├── test/                  Unit and API tests (npm test)
├── .github/workflows/     Runs the tests on GitHub for every push
└── ai-check.js            npm run ai-check: tests your Gemini key and model
```

## Tests

[![Tests](https://github.com/Pranesh2706/paisaflow-backend/actions/workflows/test.yml/badge.svg)](https://github.com/Pranesh2706/paisaflow-backend/actions/workflows/test.yml)

27 tests: helper functions (Indian-time dates, password rules) plus the real API over HTTP. They cover
sign-up and login, keeping each user's data private, adding, editing and deleting transactions,
changing the password (which logs out other devices), rate limits and input validation.

**On GitHub:** they run automatically on every push (`.github/workflows/test.yml`), each time with a fresh, empty database.

**On your computer:** the API tests need a **separate, empty** PostgreSQL database on your machine.
They never use `DATABASE_URL`, and they refuse to run against a remote database such as Railway, so your real data is safe.

```bash
createdb paisaflow_test
TEST_DATABASE_URL=postgres://postgres:yourpassword@localhost:5432/paisaflow_test npm test
```

On Windows PowerShell:

```powershell
$env:TEST_DATABASE_URL="postgres://postgres:yourpassword@localhost:5432/paisaflow_test"; npm test
```

`npm run test:unit` runs only the helper tests (no database needed).

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Start with auto-restart (nodemon) |
| `npm start` | Start for production |
| `npm test` | All tests (needs `TEST_DATABASE_URL`) |
| `npm run test:unit` | Helper tests only, no database |
| `npm run ai-check` | Check that your Gemini key and model work |

## Author

**Pranesh Raja**: [GitHub @Pranesh2706](https://github.com/Pranesh2706)
