# ITERasn hub

ITERasn hub is an all-in-one college management system for ITER / SOA university students, teachers, and admins. It pairs a vanilla HTML/CSS/JavaScript frontend (no build step) with a Node.js + Express + MySQL backend, and features a Nothing OS-inspired UI. Students can import their official SOA portal data through a headless Playwright scraper that they authorize by solving their own CAPTCHA. An AI assistant via OpenRouter/Gemini, PWA offline support, real-time updates over Socket.IO, and Electron/Android wrappers round out the platform.

## Features

- **Role dashboards** for students, teachers, and admins
- **SOA portal import** (`connect-portal`): one-click import of profile, attendance, marks, timetable, and results from the official portal
- Attendance, marks, timetables, and assignment management
- Study notes and previous-year questions (PYQs) sharing
- Forum (questions and answers)
- Clubs and events
- Payments (flows and history)
- AI assistant (OpenRouter / Gemini) and study plans
- Live notifications via Socket.IO (REST polling fallback on serverless)
- PWA with service-worker caching for offline use
- Question bank and rubric creator (teacher tools)
- Admin analytics, user management, approval queue, announcements

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | Vanilla HTML/CSS/JavaScript — no build step; Nothing OS-inspired UI design system |
| Backend | Node.js (>= 18), Express 4 |
| Database | MySQL |
| Real-time | Socket.IO 4 (degrades to REST polling on Vercel/serverless) |
| Portal import | Playwright (Chromium) headless scraper |
| AI | OpenRouter API and Google Gemini |
| PWA | Service worker + web manifest |
| Testing | Jest (jsdom), Playwright Test |
| Desktop/Mobile wrappers | Electron, native Android (Kotlin) |

## Quick start

### Prerequisites

- Node.js >= 18 and npm
- A MySQL database

### Install and run

```bash
npm install
npm run setup        # or: npm run init:db  (initialize the database schema)
npm run seed         # load demo data
npm start            # serve at http://localhost:5000
```

For development with auto-reload:

```bash
npm run dev          # nodemon server + client dev server on :3000
```

### Demo accounts

`npm run seed` creates demo-only accounts:

| Role | Registration number | Password |
| --- | --- | --- |
| Student | `STU20250001` | `Student@123` |
| Teacher | `TCH2025001` | `Teacher@123` |
| Admin | `ADM2025001` | `Admin@123456` |

These are for local development only. Change or remove them before exposing any deployment publicly.

## Environment variables

Copy `.env.example` to `.env` and fill in the values — the example file documents every variable with comments.

At minimum you need your **MySQL connection** (`DATABASE_URL`, or the individual `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` variables). The AI assistant works without any keys but is richer with optional `OPENROUTER_API_KEY` and/or `GEMINI_API_KEY`.

See [.env.example](.env.example) for the full list.

## Deployment

Detailed step-by-step guides live in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md). Summary:

| Target | Files | Notes |
| --- | --- | --- |
| Render | `render.yaml` + `Dockerfile` | One-click blueprint: Docker runtime with Playwright Chromium preinstalled, persistent uploads disk, health check on `/health` |
| Docker Compose | `docker-compose.yml`, `Dockerfile`, `nginx/nginx.conf` | Self-hosting: MySQL + app + nginx reverse proxy serving the client statically (`npm run docker:up`) |
| Vercel | `vercel.json`, `api/index.js` | Serverless function reuses the full Express app. Socket.IO degrades to REST polling; uploads are ephemeral on `/tmp` |

## Scripts

| Script | Purpose |
| --- | --- |
| `npm run setup` | Interactive project setup |
| `npm run init:db` | Initialize the database schema |
| `npm run seed` | Seed demo data (`seed:comprehensive` for a fuller dataset) |
| `npm start` | Start the production server (port 5000) |
| `npm run dev` | Dev mode: nodemon server + client dev server |
| `npm test` | Jest unit/integration tests with coverage |
| `npm run test:e2e` | Playwright end-to-end tests (`e2e/`) |
| `npm run docker:up` / `docker:down` | Docker Compose stack up/down |
| `npm run build:electron` | Build the Electron desktop app |
| `npm run build:android` | Build the Android client |

## Security model

> **SOA portal import — how credentials are handled**
>
> The SOA import never sees your password at rest. When you connect your portal:
>
> 1. The server opens a fresh headless Playwright session against `soaportals.com` and extracts the CAPTCHA image into an **in-memory** session slot.
> 2. You type your registration number, password, and the CAPTCHA solution yourself. The credentials are proxied straight into that browser session's login form.
> 3. Credentials are **never logged, cached, or persisted** — not in the database, not in logs. Only the scraped academic data is normalized and stored.
> 4. The browser session is closed as soon as extraction finishes (success or error).
> 5. Concurrent sessions are capped (`SOA_MAX_ACTIVE_SESSIONS`) so abandoned CAPTCHA slots cannot pile up.
>
> If you self-host this software, you are responsible for running it honestly and securely: keep secrets out of the repo, use HTTPS, and do not attempt to automate logins against portals you do not own.

Git-tracked files contain no secrets: `.env` and uploaded files are gitignored.

## Project structure

```text
.
├── api/                  # Vercel serverless entry; reuses the full Express app
├── client/               # Vanilla HTML/CSS/JS frontend (no build step)
│   ├── dashboard/        # Role dashboards (student-*, teacher-*, admin-*)
│   ├── css/              # Nothing OS-inspired design system
│   ├── js/               # Shared helpers; page scripts
│   └── assets/
├── server/               # Express API
│   ├── routes/           # One router per feature area
│   ├── services/         # SOA scraper, normalization/persistence, AI, chat
│   ├── middleware/       # Auth, errors
│   ├── database/         # MySQL connection, migrations
│   ├── socket/           # Socket.IO auth and room wiring
│   └── seed/             # Demo data seeders
├── e2e/                  # Playwright specs
├── android-app/          # Native Android client (Kotlin)
├── electron/             # Desktop wrapper
├── scripts/              # Setup, build, and test helper scripts
└── docs/                 # ARCHITECTURE.md, DEPLOYMENT.md
```

## Troubleshooting

**Playwright browser missing** — if SOA import reports the scraper unavailable because Chromium is not installed:

```bash
npx playwright install chromium
```

On Debian-based images use `node ./node_modules/playwright/cli.js install --with-deps chromium` (as the Dockerfile does).

**Database connection errors** — verify your MySQL credentials in `.env` match `DATABASE_URL` / the `DB_*` variables, and that the schema was initialized (`npm run init:db`).

**Port conflicts** — the API binds `PORT` (default `5000`) and the client dev server uses `3000`. Stop the conflicting process or change `PORT` in `.env`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, branch/commit conventions, and the PR checklist. Security issues: see [SECURITY.md](SECURITY.md) — please report privately instead of opening a public issue.

## License

Released under the [MIT License](LICENSE). Copyright (c) 2026 ITER Development Team.

## December 2026 documentation notes

One docs-only improvement per PR during December 2026:

- [AI chat service — operations handbook](docs/dec-2026-notes/001-ai-chat-service-operations-handbook.md) (2026-12-01)
- [Portal scraper service — operations handbook](docs/dec-2026-notes/002-portal-scraper-service-operations-handbook.md) (2026-12-01)
- [SOA data service — operations handbook](docs/dec-2026-notes/003-soa-data-service-operations-handbook.md) (2026-12-01)
- [Auth routes and session guard — operations handbook](docs/dec-2026-notes/004-auth-routes-and-session-guard-operations-handbook.md) (2026-12-01)
- [Attendance tracking — operations handbook](docs/dec-2026-notes/005-attendance-tracking-operations-handbook.md) (2026-12-01)
- [Marks and results pages — operations handbook](docs/dec-2026-notes/006-marks-and-results-pages-operations-handbook.md) (2026-12-01)
- [Timetable routes — operations handbook](docs/dec-2026-notes/007-timetable-routes-operations-handbook.md) (2026-12-02)
- [Notes and PYQ library — operations handbook](docs/dec-2026-notes/008-notes-and-pyq-library-operations-handbook.md) (2026-12-02)
- [Assignment submissions — operations handbook](docs/dec-2026-notes/009-assignment-submissions-operations-handbook.md) (2026-12-02)
- [Notification center — operations handbook](docs/dec-2026-notes/010-notification-center-operations-handbook.md) (2026-12-02)
- [Mobile navigation — operations handbook](docs/dec-2026-notes/011-mobile-navigation-operations-handbook.md) (2026-12-02)
- [Connect portal page — operations handbook](docs/dec-2026-notes/012-connect-portal-page-operations-handbook.md) (2026-12-02)
- [Landing page scripts — operations handbook](docs/dec-2026-notes/013-landing-page-scripts-operations-handbook.md) (2026-12-02)
- [Cache service — operations handbook](docs/dec-2026-notes/014-cache-service-operations-handbook.md) (2026-12-02)
- [Search service — operations handbook](docs/dec-2026-notes/015-search-service-operations-handbook.md) (2026-12-03)
- [Bulk operations service — operations handbook](docs/dec-2026-notes/016-bulk-operations-service-operations-handbook.md) (2026-12-03)
- [Admit card flow — operations handbook](docs/dec-2026-notes/017-admit-card-flow-operations-handbook.md) (2026-12-03)
- [Android app — operations handbook](docs/dec-2026-notes/018-android-app-operations-handbook.md) (2026-12-03)
- [Electron desktop shell — operations handbook](docs/dec-2026-notes/019-electron-desktop-shell-operations-handbook.md) (2026-12-03)
- [CI workflow — operations handbook](docs/dec-2026-notes/020-ci-workflow-operations-handbook.md) (2026-12-03)
- [Docker deployment — operations handbook](docs/dec-2026-notes/021-docker-deployment-operations-handbook.md) (2026-12-03)
- [Database seeding scripts — operations handbook](docs/dec-2026-notes/022-database-seeding-scripts-operations-handbook.md) (2026-12-03)
- [Chatbot widget — operations handbook](docs/dec-2026-notes/023-chatbot-widget-operations-handbook.md) (2026-12-04)
- [Offline cache and service worker — operations handbook](docs/dec-2026-notes/024-offline-cache-and-service-worker-operations-handbook.md) (2026-12-04)
- [End-to-end test suite — operations handbook](docs/dec-2026-notes/025-end-to-end-test-suite-operations-handbook.md) (2026-12-04)
- [AI chat service — troubleshooting guide](docs/dec-2026-notes/026-ai-chat-service-troubleshooting-guide.md) (2026-12-04)
- [Portal scraper service — troubleshooting guide](docs/dec-2026-notes/027-portal-scraper-service-troubleshooting-guide.md) (2026-12-04)
- [SOA data service — troubleshooting guide](docs/dec-2026-notes/028-soa-data-service-troubleshooting-guide.md) (2026-12-04)
- [Auth routes and session guard — troubleshooting guide](docs/dec-2026-notes/029-auth-routes-and-session-guard-troubleshooting-guide.md) (2026-12-04)
- [Attendance tracking — troubleshooting guide](docs/dec-2026-notes/030-attendance-tracking-troubleshooting-guide.md) (2026-12-04)
- [Marks and results pages — troubleshooting guide](docs/dec-2026-notes/031-marks-and-results-pages-troubleshooting-guide.md) (2026-12-05)
- [Timetable routes — troubleshooting guide](docs/dec-2026-notes/032-timetable-routes-troubleshooting-guide.md) (2026-12-05)
- [Notes and PYQ library — troubleshooting guide](docs/dec-2026-notes/033-notes-and-pyq-library-troubleshooting-guide.md) (2026-12-05)
- [Assignment submissions — troubleshooting guide](docs/dec-2026-notes/034-assignment-submissions-troubleshooting-guide.md) (2026-12-05)
- [Notification center — troubleshooting guide](docs/dec-2026-notes/035-notification-center-troubleshooting-guide.md) (2026-12-05)
- [Mobile navigation — troubleshooting guide](docs/dec-2026-notes/036-mobile-navigation-troubleshooting-guide.md) (2026-12-05)
- [Connect portal page — troubleshooting guide](docs/dec-2026-notes/037-connect-portal-page-troubleshooting-guide.md) (2026-12-05)
- [Landing page scripts — troubleshooting guide](docs/dec-2026-notes/038-landing-page-scripts-troubleshooting-guide.md) (2026-12-05)
- [Cache service — troubleshooting guide](docs/dec-2026-notes/039-cache-service-troubleshooting-guide.md) (2026-12-05)
- [Search service — troubleshooting guide](docs/dec-2026-notes/040-search-service-troubleshooting-guide.md) (2026-12-06)
- [Bulk operations service — troubleshooting guide](docs/dec-2026-notes/041-bulk-operations-service-troubleshooting-guide.md) (2026-12-06)
- [Admit card flow — troubleshooting guide](docs/dec-2026-notes/042-admit-card-flow-troubleshooting-guide.md) (2026-12-06)
- [Android app — troubleshooting guide](docs/dec-2026-notes/043-android-app-troubleshooting-guide.md) (2026-12-06)
- [Electron desktop shell — troubleshooting guide](docs/dec-2026-notes/044-electron-desktop-shell-troubleshooting-guide.md) (2026-12-06)
- [CI workflow — troubleshooting guide](docs/dec-2026-notes/045-ci-workflow-troubleshooting-guide.md) (2026-12-06)
- [Docker deployment — troubleshooting guide](docs/dec-2026-notes/046-docker-deployment-troubleshooting-guide.md) (2026-12-06)
- [Database seeding scripts — troubleshooting guide](docs/dec-2026-notes/047-database-seeding-scripts-troubleshooting-guide.md) (2026-12-06)
- [Chatbot widget — troubleshooting guide](docs/dec-2026-notes/048-chatbot-widget-troubleshooting-guide.md) (2026-12-07)
- [Offline cache and service worker — troubleshooting guide](docs/dec-2026-notes/049-offline-cache-and-service-worker-troubleshooting-guide.md) (2026-12-07)
- [End-to-end test suite — troubleshooting guide](docs/dec-2026-notes/050-end-to-end-test-suite-troubleshooting-guide.md) (2026-12-07)
- [AI chat service — accessibility checklist](docs/dec-2026-notes/051-ai-chat-service-accessibility-checklist.md) (2026-12-07)
- [Portal scraper service — accessibility checklist](docs/dec-2026-notes/052-portal-scraper-service-accessibility-checklist.md) (2026-12-07)
- [SOA data service — accessibility checklist](docs/dec-2026-notes/053-soa-data-service-accessibility-checklist.md) (2026-12-07)
- [Auth routes and session guard — accessibility checklist](docs/dec-2026-notes/054-auth-routes-and-session-guard-accessibility-checklist.md) (2026-12-07)
- [Attendance tracking — accessibility checklist](docs/dec-2026-notes/055-attendance-tracking-accessibility-checklist.md) (2026-12-07)
- [Marks and results pages — accessibility checklist](docs/dec-2026-notes/056-marks-and-results-pages-accessibility-checklist.md) (2026-12-08)
- [Timetable routes — accessibility checklist](docs/dec-2026-notes/057-timetable-routes-accessibility-checklist.md) (2026-12-08)
- [Notes and PYQ library — accessibility checklist](docs/dec-2026-notes/058-notes-and-pyq-library-accessibility-checklist.md) (2026-12-08)
- [Assignment submissions — accessibility checklist](docs/dec-2026-notes/059-assignment-submissions-accessibility-checklist.md) (2026-12-08)
- [Notification center — accessibility checklist](docs/dec-2026-notes/060-notification-center-accessibility-checklist.md) (2026-12-08)
- [Mobile navigation — accessibility checklist](docs/dec-2026-notes/061-mobile-navigation-accessibility-checklist.md) (2026-12-08)
- [Connect portal page — accessibility checklist](docs/dec-2026-notes/062-connect-portal-page-accessibility-checklist.md) (2026-12-08)
- [Landing page scripts — accessibility checklist](docs/dec-2026-notes/063-landing-page-scripts-accessibility-checklist.md) (2026-12-08)
- [Cache service — accessibility checklist](docs/dec-2026-notes/064-cache-service-accessibility-checklist.md) (2026-12-09)
- [Search service — accessibility checklist](docs/dec-2026-notes/065-search-service-accessibility-checklist.md) (2026-12-09)
- [Bulk operations service — accessibility checklist](docs/dec-2026-notes/066-bulk-operations-service-accessibility-checklist.md) (2026-12-09)
- [Admit card flow — accessibility checklist](docs/dec-2026-notes/067-admit-card-flow-accessibility-checklist.md) (2026-12-09)
- [Android app — accessibility checklist](docs/dec-2026-notes/068-android-app-accessibility-checklist.md) (2026-12-09)
- [Electron desktop shell — accessibility checklist](docs/dec-2026-notes/069-electron-desktop-shell-accessibility-checklist.md) (2026-12-09)
- [CI workflow — accessibility checklist](docs/dec-2026-notes/070-ci-workflow-accessibility-checklist.md) (2026-12-09)
- [Docker deployment — accessibility checklist](docs/dec-2026-notes/071-docker-deployment-accessibility-checklist.md) (2026-12-09)
- [Database seeding scripts — accessibility checklist](docs/dec-2026-notes/072-database-seeding-scripts-accessibility-checklist.md) (2026-12-09)
- [Chatbot widget — accessibility checklist](docs/dec-2026-notes/073-chatbot-widget-accessibility-checklist.md) (2026-12-10)
- [Offline cache and service worker — accessibility checklist](docs/dec-2026-notes/074-offline-cache-and-service-worker-accessibility-checklist.md) (2026-12-10)
- [End-to-end test suite — accessibility checklist](docs/dec-2026-notes/075-end-to-end-test-suite-accessibility-checklist.md) (2026-12-10)
- [AI chat service — testing notes](docs/dec-2026-notes/076-ai-chat-service-testing-notes.md) (2026-12-10)
- [Portal scraper service — testing notes](docs/dec-2026-notes/077-portal-scraper-service-testing-notes.md) (2026-12-10)
- [SOA data service — testing notes](docs/dec-2026-notes/078-soa-data-service-testing-notes.md) (2026-12-10)
- [Auth routes and session guard — testing notes](docs/dec-2026-notes/079-auth-routes-and-session-guard-testing-notes.md) (2026-12-10)
- [Attendance tracking — testing notes](docs/dec-2026-notes/080-attendance-tracking-testing-notes.md) (2026-12-10)
- [Marks and results pages — testing notes](docs/dec-2026-notes/081-marks-and-results-pages-testing-notes.md) (2026-12-11)
- [Timetable routes — testing notes](docs/dec-2026-notes/082-timetable-routes-testing-notes.md) (2026-12-11)
- [Notes and PYQ library — testing notes](docs/dec-2026-notes/083-notes-and-pyq-library-testing-notes.md) (2026-12-11)
- [Assignment submissions — testing notes](docs/dec-2026-notes/084-assignment-submissions-testing-notes.md) (2026-12-11)
- [Notification center — testing notes](docs/dec-2026-notes/085-notification-center-testing-notes.md) (2026-12-11)
- [Mobile navigation — testing notes](docs/dec-2026-notes/086-mobile-navigation-testing-notes.md) (2026-12-11)
- [Connect portal page — testing notes](docs/dec-2026-notes/087-connect-portal-page-testing-notes.md) (2026-12-11)
- [Landing page scripts — testing notes](docs/dec-2026-notes/088-landing-page-scripts-testing-notes.md) (2026-12-11)
- [Cache service — testing notes](docs/dec-2026-notes/089-cache-service-testing-notes.md) (2026-12-12)
- [Search service — testing notes](docs/dec-2026-notes/090-search-service-testing-notes.md) (2026-12-12)
- [Bulk operations service — testing notes](docs/dec-2026-notes/091-bulk-operations-service-testing-notes.md) (2026-12-12)
- [Admit card flow — testing notes](docs/dec-2026-notes/092-admit-card-flow-testing-notes.md) (2026-12-12)
- [Android app — testing notes](docs/dec-2026-notes/093-android-app-testing-notes.md) (2026-12-12)
- [Electron desktop shell — testing notes](docs/dec-2026-notes/094-electron-desktop-shell-testing-notes.md) (2026-12-12)
- [CI workflow — testing notes](docs/dec-2026-notes/095-ci-workflow-testing-notes.md) (2026-12-12)
- [Docker deployment — testing notes](docs/dec-2026-notes/096-docker-deployment-testing-notes.md) (2026-12-12)
- [Database seeding scripts — testing notes](docs/dec-2026-notes/097-database-seeding-scripts-testing-notes.md) (2026-12-13)
- [Chatbot widget — testing notes](docs/dec-2026-notes/098-chatbot-widget-testing-notes.md) (2026-12-13)
- [Offline cache and service worker — testing notes](docs/dec-2026-notes/099-offline-cache-and-service-worker-testing-notes.md) (2026-12-13)
- [End-to-end test suite — testing notes](docs/dec-2026-notes/100-end-to-end-test-suite-testing-notes.md) (2026-12-13)
