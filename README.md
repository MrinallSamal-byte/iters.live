# ITERasn hub

**Know your day before the first bell.** A campus portal for students, teachers and admins at the Institute of Technical Education and Research (ITER), SOA University: attendance, marks, timetable, notes and deadlines in one place.

> An independent student project. It is not an official SOA publication, and official records remain on the SOA portal.

![Landing page](docs/screenshots/landing.jpg)

- [Features](#features)
- [Screenshots](#screenshots)
- [Tech stack](#tech-stack)
- [Quick start](#quick-start)
- [Using real data](#using-real-data)
- [Configuration](#configuration)
- [Scripts](#scripts)
- [Project structure](#project-structure)
- [Design system](#design-system)
- [Deployment](#deployment)
- [Security](#security)
- [Troubleshooting](#troubleshooting)
- [Contributing and license](#contributing-and-license)

## Features

**Students**

- Attendance with a bunk budget (how many classes you can miss, or need to attend)
- Marks, grades and results, with a marks planner
- Timetable with calendar (`.ics`) export, and an exam countdown
- Assignments, deadlines, study notes and previous-year questions (PYQs)
- Admit card and digital ID card
- Forum, clubs, events, hostel mess menu, payments and payment history
- AI study assistant: summaries, flashcards, practice questions and study plans

**Teachers**

- Mark attendance and upload marks (including CSV import)
- Create and grade assignments, share study material
- Question bank and rubric creator
- Student list with attendance and performance

**Admins**

- User and department management, bulk import
- Approval queue, announcements and analytics
- System settings and AI service status

**Across the app**

- One-time import from the official SOA portal, where you solve the CAPTCHA yourself
- Light and dark themes, built for phones and desktops
- Installable PWA that caches public pages and assets; signed-in pages need a connection
- "Jump to page" search (`Ctrl K`)
- Live notifications over Socket.IO, with REST polling on serverless hosts

## Screenshots

| Student | Teacher |
| --- | --- |
| ![Student dashboard](docs/screenshots/student-dashboard.jpg) | ![Teacher assignments](docs/screenshots/teacher-assignments.jpg) |

| Admin, dark theme |
| --- |
| ![Admin announcements in the dark theme](docs/screenshots/admin-dark.jpg) |

The screenshots use the built-in demo accounts, which have very little data.

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | HTML, CSS and JavaScript with no build step |
| Backend | Node.js 18 or newer, Express 4 |
| Data and auth | Firebase (Firestore and Authentication) |
| Optional SQL | Postgres via `DATABASE_URL`, for portal snapshots and some features |
| Cache | In memory, or Redis |
| Real time | Socket.IO 4 |
| Portal import | Playwright (Chromium) |
| AI | OpenRouter, with Google Gemini as fallback |
| Apps | Electron desktop shell, native Android client (Kotlin) |
| Tests | Jest, Playwright Test |

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for how the pieces fit together.

## Quick start

This runs the app with demo accounts. It needs no database, Firebase project or API key.

```bash
git clone https://github.com/MrinallSamal-byte/iters.live.git
```

```bash
cd iters.live
```

```bash
npm install
```

```bash
ALLOW_LOCAL_DEMO_AUTH=true NODE_ENV=development JWT_SECRET=local-development-only npm start
```

Open <http://localhost:5000> and sign in:

| Role | Registration number | Password |
| --- | --- | --- |
| Student | `STU20250001` | `Student@123` |
| Teacher | `TCH2025001` | `Teacher@123` |
| Admin | `ADM2025001` | `Admin@123456` |

These passwords are public. Demo sign-in is ignored when `NODE_ENV=production`. The server listens on all network interfaces, so only run demo mode on a network you trust.

On Windows PowerShell, set the three variables with `$env:NAME="value"` first, or put them in a `.env` file.

For auto-reload while you work:

```bash
ALLOW_LOCAL_DEMO_AUTH=true NODE_ENV=development JWT_SECRET=local-development-only npx nodemon server/index.js
```

## Using real data

1. Copy the example configuration:

   ```bash
   cp .env.example .env
   ```

2. Add Firebase Admin credentials: either `FIREBASE_SERVICE_ACCOUNT` (the service account JSON) or `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL` and `FIREBASE_PRIVATE_KEY`.
3. Set `JWT_SECRET` to a random value of at least 32 characters (`openssl rand -hex 32`).
4. Replace the placeholder AI keys with real ones, or delete those lines to use the built-in fallback answers.
5. Optional: to fill Firestore with sample data, run `npm run seed:firebase` against a **test** project.
6. Optional: to turn on SOA portal import, set `PORTAL_FEATURES_ENABLED=true` and install the browser:

   ```bash
   npx playwright install chromium
   ```

## Configuration

[.env.example](.env.example) documents every variable. These are the ones you are most likely to need.

| Variable | Purpose |
| --- | --- |
| `PORT` | Server port (default `5000`) |
| `NODE_ENV` | `development` or `production` |
| `JWT_SECRET` | Signs sessions. Production refuses weak or short values |
| `FIREBASE_*` | Firebase Admin credentials |
| `DATABASE_URL` | Optional Postgres connection |
| `OPENROUTER_API_KEY`, `GEMINI_API_KEY` | Optional AI providers |
| `PORTAL_FEATURES_ENABLED` | Turns SOA portal import on |
| `CORS_WHITELIST` | Extra trusted origins, comma separated |
| `REDIS_URL` | Optional Redis cache |
| `CRON_SECRET` | Protects the assignment reminder job |
| `ALLOW_LOCAL_DEMO_AUTH` | Local demo accounts only |

## Scripts

| Command | What it does |
| --- | --- |
| `npm start` | Start the server |
| `npm test` | Jest tests with coverage |
| `npm run test:e2e` | Playwright tests in `e2e/` (they expect the site on port 3000) |
| `npm run test:mobile-contracts` | Tests for the API the Android app uses |
| `npm run security:check` | Scan the repository for committed secrets |
| `npm run seed:firebase` | Load sample data into Firestore |
| `npm run docker:up`, `npm run docker:down` | Docker Compose stack |
| `npm run pm2:start`, `npm run pm2:stop` | Run under PM2 |
| `npm run build:electron` | Build the desktop app |
| `npm run build:android` | Build the Android app |

The `setup`, `init:db` and `seed` scripts belong to the older MySQL schema. The running app does not need them.

## Project structure

```text
.
├── api/                  Vercel entry point, reusing the Express app
├── client/               Frontend, served as static files
│   ├── dashboard/        student-*, teacher-* and admin-* pages
│   ├── css/site/         tokens.css, base.css, site.css (public), app.css (signed in)
│   ├── js/               Shared helpers, with page scripts in js/pages/
│   └── assets/
├── server/
│   ├── routes/           One router per feature area
│   ├── services/         Portal scraper, AI, chat and data services
│   ├── middleware/       Auth and error handling
│   ├── database/         Firebase and SQL connections
│   ├── socket/           Socket.IO auth and rooms
│   └── __tests__/        Server tests
├── __tests__/            Frontend tests
├── e2e/                  Playwright specs
├── android-app/          Native Android client
├── electron/             Desktop shell
├── scripts/              Setup, build and maintenance scripts
└── docs/                 Architecture, deployment and notes
```

## Design system

The web interface uses one visual system, "campus register": chalkboard green for structure, highlighter yellow for where you are, and the SOA seal's red for errors and destructive actions.

- Colours, type, spacing and radii live in [client/css/site/tokens.css](client/css/site/tokens.css). Change them there rather than in individual pages.
- Fonts (Google Fonts): Bricolage Grotesque for headings, Instrument Sans for text, Spline Sans Mono for figures and Caveat for handwritten notes.
- Public pages are styled by `site.css`, signed-in pages by `app.css`.
- The hand-made layer is `studio.css` (every page) and `studio-home.css` (landing and creator), loaded after those. It holds the per-page headings, chalkboards, paper objects and empty states; the drawings and the bell mascot are in `client/js/studio.js`. A new signed-in page needs `data-page` and `data-surface` on its `<body>`.
- When you change cached files, bump `CACHE_VERSION` in `client/service-worker.js`.

The native Android app has its own interface and does not use this system.

## Deployment

The full guide is [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

Cloudflare Pages publishes only `client/`, with no server behind it. There, the sign-in and registration pages show an "under maintenance" notice (`client/js/maintenance.js`). It disappears once `/api/health` answers with JSON.

| Target | Files | Notes |
| --- | --- | --- |
| Vercel | `vercel.json`, `api/index.js` | Serverless: no Socket.IO push, uploads are not kept, SOA import needs your own Chromium |
| Render | `render.yaml`, `Dockerfile` | All features, with a persistent uploads disk |
| Cloudflare Pages | `wrangler.toml` | Static frontend only: there is no API, so sign-in and data do not work |
| Docker Compose | `docker-compose.yml`, `Dockerfile`, `nginx/nginx.conf` | Self-hosted app behind nginx |
| PM2 | `ecosystem.config.js` | Process manager on your own server |

## Security

**How the SOA import treats your password**

1. The server opens a fresh headless browser session against the official portal and keeps the CAPTCHA in memory.
2. You type your registration number, password and CAPTCHA. They are passed straight into that session.
3. Your password is never logged, cached or saved. Only the imported academic data is stored.
4. The session closes when the import ends, whether it succeeds or fails.
5. The number of concurrent sessions is capped (`SOA_MAX_ACTIVE_SESSIONS`).

If you host this yourself, keep secrets out of the repository, use HTTPS, and only automate sign-ins for accounts whose owners are signing in themselves.

To report a vulnerability, follow [SECURITY.md](SECURITY.md) and please do not open a public issue.

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Demo sign-in is rejected | Check `ALLOW_LOCAL_DEMO_AUTH=true` and that `NODE_ENV` is not `production` |
| Google sign-in says it is unavailable | Firebase Admin credentials are missing or invalid; see the server log |
| SOA import is unavailable | Set `PORTAL_FEATURES_ENABLED=true` and run `npx playwright install chromium` |
| AI answers look generic | No working AI key; add one and restart |
| Port already in use | Set a different `PORT` |
| Old styles still showing | Hard refresh, or clear the site's service worker |

## Contributing and license

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, commit style and the pull request checklist, and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Release history is in [CHANGELOG.md](CHANGELOG.md), and working notes are in [docs/dec-2026-notes](docs/dec-2026-notes/README.md).

Released under the [MIT License](LICENSE). Copyright (c) 2026 ITER Development Team.
