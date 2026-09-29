# Launchpad Broadcast Console

A dashboard for sending WhatsApp broadcasts to NxtWave Launchpad college groups via Whapi.cloud.

## Stack
- Node.js 20 + Express
- Vanilla HTML/JS frontend (`public/index.html`)
- Group data in `data/groups.json`
- Runtime state persisted in `data/state.json`

## How to run
```
npm install
npm start
```
The server listens on `PORT` (defaults to 3000; set `PORT=5000` for Replit webview).

## Required secret
- `WHAPI_TOKEN` — your Whapi.cloud bearer token (set in Replit Secrets, never in code)

## Uptime Monitoring

The `/api/status` endpoint (returns HTTP 200 when the server is healthy) is used as the health-check target for external uptime monitors.

### Setting up UptimeRobot (free tier, 5-minute checks)

1. Create a free account at https://uptimerobot.com
2. Click **+ Add New Monitor**
3. Choose **HTTP(s)** as the monitor type
4. Fill in:
   - **Friendly Name:** Launchpad Broadcast Console
   - **URL:** `https://<your-app>.replit.app/api/status`  
     *(replace with your actual `.replit.app` URL from the Publishing tab)*
   - **Monitoring Interval:** 5 minutes
5. Under **Alert Contacts**, add your email address (or connect a Slack channel via the integrations section)
6. Click **Create Monitor**

You'll receive an email/Slack alert within minutes of the app going offline, and another when it recovers.

### Alternative: BetterStack (1-minute checks)

1. Sign up at https://betterstack.com/uptime
2. Click **New Monitor → Website**
3. Set the URL to `https://<your-app>.replit.app/api/status`
4. Set check frequency to **1 minute**
5. Add an alert policy (email, Slack, PagerDuty, etc.)

> **Note:** The app must be published (deployed) before the monitor URL is reachable. Publish via the **Publishing** tab in Replit first.

## User preferences
- Do not modify application code unless explicitly asked.
