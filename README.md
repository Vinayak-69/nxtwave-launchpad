# Launchpad Broadcast Console

A small dashboard for sending a WhatsApp broadcast to the NxtWave Launchpad
college groups via Whapi.cloud, with live progress and a downloadable report.

## Deploy free, 24/7 on Northflank (recommended)

Northflank's free **Sandbox** plan runs 2 services that never sleep (a card
is required for verification only).

1. **Database:** in Neon, open a project → **Databases → New database**
   `launchpad` → copy its connection string. The app creates its table itself.
2. **Northflank:** sign up with GitHub at https://northflank.com and add a card.
   Create a project (region **Asia South – Delhi**), then
   **Create new → Service → Combined service**:
   - Repository `Vinayak-69/nxtwave-launchpad`, branch `main`
   - Build type **Dockerfile** (`/Dockerfile`)
   - Port **5000**, protocol HTTP, **Public** ✔
   - Environment → **Runtime variables** (mark as secret):
     `DATABASE_URL`, `WHAPI_TOKEN`, `DASHBOARD_PASSWORD`
   - Health check (optional): HTTP `/healthz` on port 5000
3. Click **Create service**. The public URL appears on the service page.
4. Whapi channel settings → webhook URL:
   `https://<your-northflank-url>/api/webhook/whapi`
5. Open the dashboard, log in, and paste the Discord webhook under **Settings**.

Pushes to `main` rebuild and redeploy automatically (CI is on by default).

## Alternative: Render + Neon + UptimeRobot

1. **Database (Neon, free):** sign in at https://neon.tech with GitHub →
   create a project (region: Singapore) → copy the **connection string**
   (`postgresql://...?sslmode=require`). The app creates its table itself.
2. **App (Render, free):** sign in at https://render.com with GitHub →
   **New → Blueprint** → pick this repo. `render.yaml` sets everything up;
   fill in the three secrets it asks for:
   - `DATABASE_URL` — the Neon connection string
   - `WHAPI_TOKEN` — your Whapi.cloud token
   - `DASHBOARD_PASSWORD` — the dashboard login password
   Click **Apply**. Your link is `https://launchpad-broadcast.onrender.com`
   (or similar — shown on the service page).
3. **Keep it awake (UptimeRobot, free):** Render's free tier sleeps after
   15 min without traffic, which would stop scheduled broadcasts. At
   https://uptimerobot.com add an **HTTP(s)** monitor for
   `https://<your-app>.onrender.com/healthz` every **5 minutes**.
4. **Whapi webhook:** in the Whapi channel settings, set the webhook URL to
   `https://<your-app>.onrender.com/api/webhook/whapi` (for delivered/read stats).
5. Open the dashboard, log in, and re-enter the Discord webhook under
   **Settings** (settings and history live in the database, so a new
   database starts empty).

Every push to `main` redeploys automatically.

## Deploy on Replit

1. Create a new Replit → **Import from GitHub** (if you push this folder to
   a repo) or **Node.js** template, then upload all files in this folder
   keeping the same structure (`index.js`, `public/index.html`,
   `data/groups.json`, `package.json`).
2. Open the **Secrets** tab (lock icon in the left sidebar) and add:
   - Key: `WHAPI_TOKEN`
   - Value: your Whapi.cloud bearer token
   Do **not** paste the token into any file — the app reads it from this
   environment variable only.

   Strongly recommended: also add `DASHBOARD_PASSWORD`. When it's set, the
   dashboard and API ask for a login (any username, this password), so
   nobody who finds the URL can broadcast to all the groups. The Whapi
   webhook endpoint stays open.
3. Click **Run**. Replit will run `npm install` then `npm start`
   automatically (from `package.json`).
4. Open the webview URL Replit gives you — that's your dashboard.
5. To keep it reachable any time (not just while you have the tab open),
   turn on Replit's **Always On** / deploy as a Reserved VM / Autoscale
   deployment from the Deploy button.

## Using it

- Type the message in the **Compose** box.
- **Send to test group only** is checked by default — it only sends to the
  "Whapi Testing" group. Uncheck it to send to all ~90 college groups.
- **Start broadcast** kicks off the send, 12 seconds apart per group (same
  safe delay as the original script) so you don't get rate-limited or
  flagged by WhatsApp.
- Progress, per-group status, and a live log update automatically.
- **Stop after current** finishes the in-flight message, then halts — it
  won't cut off mid-send.
- If the run is interrupted (stopped, or the Repl restarts), **Resume last
  run** picks up exactly where it left off — already-sent groups are never
  re-sent.
- Once a run has stopped, **FAILED** groups (and a failed Discord post) get a
  **Retry** button; stuck **PENDING** groups get **Retry** / **Skip**.
- Discord: messages over 2000 characters are split into several posts, the
  image is attached to the first one, and WhatsApp `*bold*` / `~strike~`
  become Discord `**bold**` / `~~strike~~`.
- Scheduled broadcasts survive restarts/redeploys. One that came due while
  the server was down is sent on startup if it is less than 30 minutes late,
  otherwise it is dropped (and logged) rather than sent hours late.
- Uploaded images are backed up in Postgres, so they survive redeploys too.
- **Download report (CSV)** exports the full send log (group, status,
  timestamp, raw API response) once a run finishes.

## Files

- `index.js` — Express server: send loop, checkpointing, status/report APIs.
- `public/index.html` — the dashboard UI (polls `/api/status` every 1.5s).
- `data/groups.json` — college name → WhatsApp group ID mapping. Edit this
  file directly to add/remove groups.
- `data/state.json` — auto-created at runtime to persist job progress
  (safe to delete between unrelated runs).

## Notes on the token

The original script had the Whapi token hardcoded in plain text inside the
Apps Script file. This version pulls it from `process.env.WHAPI_TOKEN`
(a Replit Secret) instead, so it's never visible in code, in a shared repo,
or to anyone you show the file to. If this token has already been shared
anywhere outside Replit's Secrets, it's worth rotating it in your Whapi.cloud
dashboard.
