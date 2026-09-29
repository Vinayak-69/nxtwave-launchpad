---
name: PostgreSQL storage migration
description: All runtime data uses a single app_data JSONB table in Replit PostgreSQL — not JSON files.
---

# PostgreSQL Storage

## The rule
All four runtime data stores use `dbGet(key, fallback)` / `dbSet(key, value)` helpers backed by a single PostgreSQL table. JSON files are gone for runtime data.

**Why:** Replit VM deployments create a fresh container on every publish. Local JSON files are wiped on each redeploy. PostgreSQL survives independently of deploys.

## Table
```sql
CREATE TABLE IF NOT EXISTS app_data (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
```

## Keys in use
| key | contains |
|-----|----------|
| `history` | array of broadcast history objects |
| `state` | current job state object |
| `schedules` | array of scheduled broadcast entries |
| `settings` | `{ discordWebhookUrl }` |

## Pattern
- `saveState/saveHistory/saveSchedules/saveAppSettings` are fire-and-forget (no await at call sites).
- All async loading happens inside `init()`, which calls `app.listen()` at the end.
- `scheduleQueue` and `appSettings` start as empty defaults; `init()` populates them from DB before the server opens.

## How to apply
- Any new persistent data: add a new key to `app_data` via `dbGet/dbSet`.
- Do NOT go back to fs.writeFileSync for runtime data.
- `data/groups.json` is the only file still read from disk (static config, committed to git).
