const express = require("express");
const fs = require("fs");
const path = require("path");
const multer = require("multer");
const { Pool } = require("pg");

const app = express();
app.use(express.json());

// ---- Optional password protection ----
// Set DASHBOARD_PASSWORD in Secrets to require a login (any username) before
// anyone can open the dashboard or call the API. The Whapi webhook stays open
// because Whapi can't send credentials.
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || "";
app.use((req, res, next) => {
  if (!DASHBOARD_PASSWORD || req.path === "/api/webhook/whapi" || req.path === "/healthz") return next();
  const [scheme, encoded] = (req.headers.authorization || "").split(" ");
  if (scheme === "Basic" && encoded) {
    const pass = Buffer.from(encoded, "base64").toString().split(":").slice(1).join(":");
    const a = Buffer.from(pass), b = Buffer.from(DASHBOARD_PASSWORD);
    if (a.length === b.length && require("crypto").timingSafeEqual(a, b)) return next();
  }
  res.set("WWW-Authenticate", 'Basic realm="Launchpad Broadcast Console"');
  res.status(401).send("Authentication required.");
});

app.use(express.static(path.join(__dirname, "public")));

const GROUPS_PATH = path.join(__dirname, "data", "groups.json");
const UPLOADS_DIR    = path.join(__dirname, "public", "uploads");
const MAX_SCHEDULE_QUEUE = 5; // max pending scheduled entries at once
const DELAY_MS = 12000; // safe delay between sends, same as the original script
const MISSED_GRACE_MS = 30 * 60 * 1000; // fire schedules missed during downtime if < 30 min late
const HTTP_TIMEOUT_MS = 60000; // a hung request must not stall the whole broadcast
const DISCORD_MAX_CHARS = 2000;

if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

// ---- PostgreSQL persistent storage (survives redeploys) ----
const pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });

async function dbGet(key, fallback) {
  try {
    const { rows } = await pool.query("SELECT value FROM app_data WHERE key=$1", [key]);
    return rows.length ? rows[0].value : fallback;
  } catch (e) {
    console.error("[DB] GET error:", e.message);
    return fallback;
  }
}

function dbSet(key, value) {
  pool.query(
    "INSERT INTO app_data(key,value,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(key) DO UPDATE SET value=$2::jsonb, updated_at=NOW()",
    [key, JSON.stringify(value)]
  ).catch((e) => console.error("[DB] SET error:", e.message));
}

const upload = multer({
  dest: UPLOADS_DIR,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB cap
  fileFilter: (req, file, cb) => {
    if (!file.mimetype.startsWith("image/")) return cb(new Error("Only image files are allowed."));
    cb(null, true);
  },
});

// ---- Whapi token: set this in Replit's Secrets tab as WHAPI_TOKEN ----
// Never hardcode the token in this file.
const WHAPI_TOKEN = process.env.WHAPI_TOKEN;

function loadGroups() {
  return JSON.parse(fs.readFileSync(GROUPS_PATH, "utf8"));
}

function saveState(state) {
  dbSet("state", state);
}

// ---- Broadcast history ----
let history = [];

function saveHistory() {
  dbSet("history", history);
}

function defaultLabel(testOnly, date) {
  const d = date || new Date();
  const dateStr = d.toLocaleDateString("en-IN", { day: "numeric", month: "short" });
  const timeStr = d.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit" });
  return `${testOnly ? "Test" : "Broadcast"} — ${dateStr}, ${timeStr}`;
}

function archiveJob() {
  if (!job.startedAt) return; // job never actually ran
  const id = job.startedAt.replace(/[:.]/g, "-");
  if (history.find((h) => h.id === id)) return; // already archived
  history.unshift({
    id,
    label: job.label || defaultLabel(job.testOnly, new Date(job.startedAt)),
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    testOnly: job.testOnly,
    sendTo: job.sendTo || "whatsapp",
    discordSent: job.discordSent ?? null,
    imageFilename: job.imageFilename || null,
    total: job.total,
    sentCount: job.sentCount,
    failedCount: job.failedCount,
    deliveredCount: job.deliveredCount || 0,
    readCount: job.readCount || 0,
    message: job.message,
    log: job.log,
  });
  saveHistory();
}

// In-memory job state — loaded from DB on startup
let job = {
  running: false,
  stopRequested: false,
  label: "",
  message: "",
  testOnly: false,
  sendTo: "whatsapp",
  discordSent: null,
  total: 0,
  currentIndex: 0,
  sentCount: 0,
  failedCount: 0,
  deliveredCount: 0,
  readCount: 0,
  startedAt: null,
  finishedAt: null,
  autoResumed: false,
  log: [],
};

let wasInterrupted = false; // set in init()

async function init() {
  // Create the storage table on a fresh database (e.g. a new Neon/Render DB)
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS app_data (
      key TEXT PRIMARY KEY,
      value JSONB NOT NULL,
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  } catch (e) {
    console.error("[DB] Could not create app_data table — is DATABASE_URL set?", e.message);
  }

  // Load all persistent data from PostgreSQL
  const savedState = await dbGet("state", null);
  if (savedState) {
    Object.assign(job, savedState);
    wasInterrupted = job.running === true && !!job.message && job.currentIndex < job.total;
    job.running = false;
    job.stopRequested = false;
    job.autoResumed = false;
  }

  history = await dbGet("history", []);

  // Backfill msgId from saved response JSON for history entries that pre-date this feature
  let backfillDirty = false;
  for (const hist of history) {
    if (!hist.log) continue;
    for (const entry of hist.log) {
      if (entry.msgId || !entry.response) continue;
      try {
        const parsed = JSON.parse(entry.response);
        if (parsed.message && parsed.message.id) { entry.msgId = parsed.message.id; backfillDirty = true; }
      } catch (e) {}
    }
  }
  if (backfillDirty) { saveHistory(); console.log("[STARTUP] Backfilled msgId on existing history log entries."); }

  // Archive any completed run from saved state that isn't in history yet
  if (job.startedAt && job.finishedAt) archiveJob();

  const savedSchedules = await dbGet("schedules", []);
  scheduleQueue = savedSchedules;

  appSettings = await dbGet("settings", { discordWebhookUrl: "" });

  // Re-arm schedule timers. Entries whose time passed while the server was
  // down fire now if they're less than MISSED_GRACE_MS late; older ones are
  // dropped rather than sending a stale message hours late.
  const now = Date.now();
  for (const entry of [...scheduleQueue]) {
    const lateBy = now - new Date(entry.fireAt).getTime();
    if (lateBy < 0) {
      armScheduleEntry(entry);
    } else if (lateBy <= MISSED_GRACE_MS) {
      console.log(`[SCHEDULE] "${entry.label}" was due ${Math.round(lateBy / 1000)}s ago while offline — firing now.`);
      scheduleTimers[entry.id] = setTimeout(() => fireScheduledEntry(entry.id), 5000);
    } else {
      console.warn(`[SCHEDULE] Dropping "${entry.label}" — it was due at ${entry.fireAt} while the server was offline.`);
      scheduleQueue = scheduleQueue.filter((e) => e.id !== entry.id);
    }
  }
  saveSchedules();

  // Auto-resume an interrupted broadcast
  if (wasInterrupted) {
    console.log("[STARTUP] Detected interrupted broadcast — auto-resuming...");
    job.autoResumed = true;
    setTimeout(() => runJob(job.currentIndex), 3000);
  }

  const port = Number(process.env.PORT) || 5000;
  app.listen(port, () => {
    console.log(`Whapi dashboard running on port ${port}`);
    console.log("Webhook endpoint: POST /api/webhook/whapi  (configure this URL in your Whapi channel settings)");
  });
}

// ---- Schedule queue ----
// Persisted to data/schedules.json; timers are in-memory only.
// Each entry: { id, fireAt, message, testOnly }

function saveSchedules() {
  dbSet("schedules", scheduleQueue.map(({ id, fireAt, label, message, testOnly, sendTo, imageFilename }) =>
    ({ id, fireAt, label, message, testOnly, sendTo: sendTo || "whatsapp", imageFilename: imageFilename || null })));
}

// ---- Image upload ----
// Files live in public/uploads for serving, but that folder is wiped on every
// Replit redeploy, so each image is also backed up in app_data under
// "upload:<filename>" and restored to disk on demand.
const MIME_BY_EXT = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };

function mimeFor(filename) {
  return MIME_BY_EXT[path.extname(filename).toLowerCase().slice(1)] || "image/jpeg";
}

function isSafeFilename(filename) {
  return !!filename && !/[\/\\]|\.\./.test(filename);
}

// Returns { data: Buffer, mime } or null if the image can't be found anywhere.
async function loadImage(filename) {
  if (!isSafeFilename(filename)) return null;
  const filePath = path.join(UPLOADS_DIR, filename);
  try {
    return { data: fs.readFileSync(filePath), mime: mimeFor(filename) };
  } catch (e) { /* not on disk — try the DB backup */ }
  const saved = await dbGet("upload:" + filename, null);
  if (!saved || !saved.b64) return null;
  const data = Buffer.from(saved.b64, "base64");
  try { fs.writeFileSync(filePath, data); } catch (e) { /* serving copy only */ }
  return { data, mime: saved.mime || mimeFor(filename) };
}

app.post("/api/upload-image", upload.single("image"), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No image file received." });
  // Rename to give it a proper extension
  const ext = ((req.file.originalname.match(/\.(jpe?g|png|gif|webp)$/i) || [])[0] || ".jpg").toLowerCase();
  const newName = req.file.filename + ext;
  const newPath = path.join(UPLOADS_DIR, newName);
  fs.renameSync(req.file.path, newPath);
  try {
    await pool.query(
      "INSERT INTO app_data(key,value,updated_at) VALUES($1,$2::jsonb,NOW()) ON CONFLICT(key) DO UPDATE SET value=$2::jsonb, updated_at=NOW()",
      ["upload:" + newName, JSON.stringify({ mime: mimeFor(newName), b64: fs.readFileSync(newPath).toString("base64") })]
    );
  } catch (e) {
    console.error("[UPLOAD] Could not back up image to DB (it will be lost on redeploy):", e.message);
  }
  res.json({ filename: newName, url: `/uploads/${newName}` });
});

// express.static misses after a redeploy wiped public/uploads — restore from DB.
app.get("/uploads/:filename", async (req, res) => {
  const image = await loadImage(req.params.filename);
  if (!image) return res.sendStatus(404);
  res.type(image.mime).send(image.data);
});

app.delete("/api/upload-image/:filename", (req, res) => {
  const { filename } = req.params;
  if (!isSafeFilename(filename)) {
    return res.status(400).json({ error: "Invalid filename." });
  }
  // Keep images that a scheduled broadcast still needs
  if (scheduleQueue.some((e) => e.imageFilename === filename) || (job.running && job.imageFilename === filename)) {
    return res.json({ deleted: false, reason: "Image is still used by a scheduled or running broadcast." });
  }
  const filePath = path.join(UPLOADS_DIR, filename);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  pool.query("DELETE FROM app_data WHERE key=$1", ["upload:" + filename]).catch(() => {});
  res.json({ deleted: true });
});

// ---- App settings (Discord webhook URL, etc.) ----
let appSettings = { discordWebhookUrl: "" };

function saveAppSettings(s) {
  appSettings = s;
  dbSet("settings", s);
}

// ---- Discord send ----
// WhatsApp formatting (*bold*, _italic_, ~strike~) is converted to Discord
// markdown, messages over 2000 chars are split on line/word boundaries, and
// the image (if any) is attached to the first chunk.

function whatsappToDiscordMarkdown(text) {
  return text
    .replace(/(^|[\s(])\*(?!\s)([^*\n]+?)(?<!\s)\*(?=[\s).,!?:;]|$)/gm, "$1**$2**")
    .replace(/(^|[\s(])~(?!\s)([^~\n]+?)(?<!\s)~(?=[\s).,!?:;]|$)/gm, "$1~~$2~~");
}

function splitForDiscord(text, max = DISCORD_MAX_CHARS) {
  const chunks = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(" ", max);
    if (cut < max * 0.5) cut = max;
    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\s+/, "");
  }
  if (rest.trim()) chunks.push(rest);
  return chunks;
}

async function postDiscordChunk(url, content, image, imageFilename) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let body, headers = {};
    const payload = { content };
    if (image) {
      body = new FormData();
      body.append("payload_json", JSON.stringify(payload));
      body.append("files[0]", new Blob([image.data], { type: image.mime }), imageFilename);
    } else {
      body = JSON.stringify(payload);
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
    const text = await res.text();
    if (res.status === 429 && attempt < 2) {
      let wait = 2;
      try { wait = JSON.parse(text).retry_after || wait; } catch (e) {}
      await sleep(Math.ceil(wait * 1000) + 250);
      continue;
    }
    return { ok: res.ok, code: res.status, body: text };
  }
}

async function sendDiscordMessage(text, imageFilename) {
  const url = appSettings.discordWebhookUrl;
  if (!url) return { ok: false, error: "No Discord webhook URL configured." };
  try { new URL(url); } catch (e) { return { ok: false, error: "Invalid webhook URL." }; }

  let image = null;
  if (imageFilename) {
    image = await loadImage(imageFilename);
    if (!image) return { ok: false, error: `Image file not found: ${imageFilename}` };
  }

  const chunks = splitForDiscord(whatsappToDiscordMarkdown(text));
  if (!chunks.length) chunks.push("");
  const responses = [];
  try {
    for (let i = 0; i < chunks.length; i++) {
      const r = await postDiscordChunk(url, chunks[i], i === 0 ? image : null, imageFilename);
      responses.push(r.body);
      if (!r.ok) {
        const partial = i > 0 ? ` (after ${i} of ${chunks.length} parts were posted)` : "";
        return { ok: false, code: r.code, error: `Discord HTTP ${r.code}${partial}: ${r.body}` };
      }
    }
  } catch (err) {
    return { ok: false, error: String(err) };
  }
  return { ok: true, code: 200, body: chunks.length > 1 ? `Posted in ${chunks.length} parts` : responses[0] };
}

let scheduleQueue = []; // populated from DB in init()
const scheduleTimers = {}; // id → setTimeout handle

function fireScheduledEntry(id) {
  const entry = scheduleQueue.find((e) => e.id === id);
  if (!entry) return; // already cancelled

  // If a broadcast is running, wait and retry in 5 s
  if (job.running) {
    scheduleTimers[id] = setTimeout(() => fireScheduledEntry(id), 5000);
    return;
  }

  // Remove from queue and fire
  scheduleQueue = scheduleQueue.filter((e) => e.id !== id);
  delete scheduleTimers[id];
  saveSchedules();

  console.log(`[SCHEDULE] ⏰ Firing ${entry.testOnly ? "test" : "broadcast"} — "${entry.message.slice(0, 40)}"`);

  job = {
    running: false,
    stopRequested: false,
    label: entry.label || defaultLabel(entry.testOnly, new Date(entry.fireAt)),
    message: entry.message,
    testOnly: entry.testOnly,
    sendTo: entry.sendTo || "whatsapp",
    discordSent: null,
    imageFilename: entry.imageFilename || null,
    total: 0,
    currentIndex: 0,
    sentCount: 0,
    failedCount: 0,
    deliveredCount: 0,
    readCount: 0,
    startedAt: null,
    finishedAt: null,
    autoResumed: false,
    log: [],
  };
  saveState(job);
  runJob();
}

// setTimeout fires immediately for delays above ~24.8 days, so long waits are
// chained in chunks.
const MAX_TIMER_MS = 2147483647;

function armScheduleEntry(entry) {
  const delay = new Date(entry.fireAt).getTime() - Date.now();
  if (delay <= 0) return false;
  scheduleTimers[entry.id] = delay > MAX_TIMER_MS
    ? setTimeout(() => armScheduleEntry(entry), MAX_TIMER_MS)
    : setTimeout(() => fireScheduledEntry(entry.id), delay);
  return true;
}

function cancelScheduleEntry(id) {
  if (scheduleTimers[id]) {
    clearTimeout(scheduleTimers[id]);
    delete scheduleTimers[id];
  }
  scheduleQueue = scheduleQueue.filter((e) => e.id !== id);
  saveSchedules();
}

const WHAPI_API_URL = (process.env.WHAPI_API_URL || "https://gate.whapi.cloud").replace(/\/$/, "");

async function sendWhapiMessage(groupId, message, imageFilename) {
  let payload, apiPath;
  if (imageFilename) {
    const image = await loadImage(imageFilename);
    if (!image) return { code: 0, body: `Image file not found: ${imageFilename}` };
    payload = {
      to: groupId,
      media: `data:${image.mime};base64,${image.data.toString("base64")}`,
      caption: message,
    };
    apiPath = "/messages/image";
  } else {
    payload = { to: groupId, body: message };
    apiPath = "/messages/text";
  }

  try {
    const res = await fetch(WHAPI_API_URL + apiPath, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + WHAPI_TOKEN },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
    });
    return { code: res.status, body: await res.text() };
  } catch (err) {
    return { code: 0, body: String(err) };
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runJob() {
  const allGroups = loadGroups();
  const sendToDiscord  = job.sendTo === "discord" || job.sendTo === "both";
  const sendToWhatsapp = !job.sendTo || job.sendTo === "whatsapp" || job.sendTo === "both";

  const groups = sendToWhatsapp
    ? (job.testOnly ? allGroups.filter((g) => g.name === "Whapi Testing") : allGroups.filter((g) => g.name !== "Whapi Testing"))
    : [];

  job.total = groups.length;
  job.running = true;
  job.stopRequested = false;
  job.startedAt = new Date().toISOString();
  job.finishedAt = null;
  saveState(job);

  // ---- Discord: one-shot send (skip if already attempted on a resumed run) ----
  if (sendToDiscord && job.discordSent == null) {
    const discordEntry = {
      name: "Discord webhook",
      groupId: "discord",
      isDiscord: true,
      status: "PENDING",
      timestamp: new Date().toISOString(),
      response: "",
    };
    job.log.push(discordEntry);
    saveState(job);
    const dResult = await sendDiscordMessage(job.message, job.imageFilename || null);
    discordEntry.status   = dResult.ok ? "SENT" : "FAILED";
    discordEntry.response = dResult.error || dResult.body || "";
    discordEntry.timestamp = new Date().toISOString();
    job.discordSent = dResult.ok;
    console.log(`[DISCORD] ${dResult.ok ? "✓ sent" : "✗ failed"} ${dResult.error || ""}`);
    saveState(job);
  }

  // ---- WhatsApp group loop ----
  for (let i = job.currentIndex; i < groups.length; i++) {
    if (job.stopRequested) break;

    const g = groups[i];

    // Phase 1: commit intent before sending so a crash mid-send never causes a
    // duplicate on resume.  The index is advanced and a PENDING entry is written
    // to disk first; the worst-case outcome of a crash here is a skipped group,
    // not a double-send.
    const pendingEntry = {
      name: g.name,
      groupId: g.groupId,
      status: "PENDING",
      timestamp: new Date().toISOString(),
      response: "",
    };
    job.log.push(pendingEntry);
    job.currentIndex = i + 1;
    saveState(job);

    // Phase 2: perform the actual send and update the log entry in place.
    const result = await sendWhapiMessage(g.groupId, job.message, job.imageFilename || null);
    const ok = result.code === 200;

    pendingEntry.status = ok ? "SENT" : "FAILED";
    pendingEntry.response = result.body;
    if (ok) {
      job.sentCount++;
      try {
        const parsed = JSON.parse(result.body);
        if (parsed.message && parsed.message.id) pendingEntry.msgId = parsed.message.id;
      } catch (e) {}
    } else {
      job.failedCount++;
    }

    saveState(job);

    if (i < groups.length - 1 && !job.stopRequested) {
      await sleep(DELAY_MS);
    }
  }

  job.running = false;
  job.finishedAt = new Date().toISOString();
  saveState(job);
  archiveJob();
}

app.get("/api/groups", (req, res) => {
  res.json(loadGroups());
});

// Open health check for the host and uptime pinger (reveals nothing sensitive)
app.get("/healthz", (req, res) => {
  res.json({ ok: true, running: job.running });
});

app.get("/api/status", (req, res) => {
  res.json(job);
});

app.post("/api/send", (req, res) => {
  if (job.running) {
    return res.status(409).json({ error: "A job is already running." });
  }

  const { message, testOnly, label, sendTo, imageFilename } = req.body;
  const needsWhatsapp = !sendTo || sendTo === "whatsapp" || sendTo === "both";
  if (needsWhatsapp && !WHAPI_TOKEN) {
    return res.status(500).json({
      error: "WHAPI_TOKEN is not set. Add it in Replit's Secrets tab before sending.",
    });
  }
  if (!message || !message.trim()) {
    return res.status(400).json({ error: "Message cannot be empty." });
  }

  // Fresh run
  job = {
    running: false,
    stopRequested: false,
    label: (label || "").trim() || defaultLabel(!!testOnly),
    message,
    testOnly: !!testOnly,
    sendTo: sendTo || "whatsapp",
    discordSent: null,
    imageFilename: imageFilename || null,
    total: 0,
    currentIndex: 0,
    sentCount: 0,
    failedCount: 0,
    deliveredCount: 0,
    readCount: 0,
    startedAt: null,
    finishedAt: null,
    log: [],
  };
  saveState(job);

  runJob(); // fire and forget; poll /api/status for progress
  res.json({ started: true });
});

app.post("/api/resume", (req, res) => {
  // Resume a previously interrupted run from its checkpoint (same message, same log)
  if (job.running) {
    return res.status(409).json({ error: "A job is already running." });
  }
  if (!job.message) {
    return res.status(400).json({ error: "No previous run to resume." });
  }
  const resumeNeedsWhatsapp = !job.sendTo || job.sendTo === "whatsapp" || job.sendTo === "both";
  if (resumeNeedsWhatsapp && !WHAPI_TOKEN) {
    return res.status(500).json({
      error: "WHAPI_TOKEN is not set. Add it in Replit's Secrets tab before sending.",
    });
  }
  runJob();
  res.json({ resumed: true });
});

app.get("/api/schedules", (req, res) => {
  res.json(
    scheduleQueue.map(({ id, fireAt, label, message, testOnly }) => ({
      id,
      fireAt,
      label,
      testOnly,
      messagePreview: message.slice(0, 60),
    }))
  );
});

app.post("/api/schedule", (req, res) => {
  const { message, testOnly, scheduledAt } = req.body;
  const schedNeedsWhatsapp = !req.body.sendTo || req.body.sendTo === "whatsapp" || req.body.sendTo === "both";
  if (schedNeedsWhatsapp && !WHAPI_TOKEN) {
    return res.status(500).json({ error: "WHAPI_TOKEN is not set. Add it in Replit's Secrets tab before sending." });
  }
  if (!message || !message.trim()) {
    return res.status(400).json({ error: "Message cannot be empty." });
  }
  if (!scheduledAt) {
    return res.status(400).json({ error: "Pick a date and time for the broadcast." });
  }
  const fireAt = new Date(scheduledAt);
  if (isNaN(fireAt.getTime()) || fireAt <= new Date()) {
    return res.status(400).json({ error: "Scheduled time must be in the future." });
  }

  if (scheduleQueue.length >= MAX_SCHEDULE_QUEUE) {
    return res.status(429).json({ error: `You already have ${MAX_SCHEDULE_QUEUE} broadcasts queued. Cancel one before adding another.` });
  }

  const id = `sched-${fireAt.toISOString().replace(/[:.]/g, "-")}`;
  if (scheduleQueue.find((e) => e.id === id)) {
    return res.status(409).json({ error: "A broadcast is already scheduled for that exact time. Pick a different time." });
  }

  const { label, sendTo, imageFilename } = req.body;
  const entry = { id, fireAt: fireAt.toISOString(), label: (label || "").trim() || defaultLabel(!!testOnly, fireAt), message: message.trim(), testOnly: !!testOnly, sendTo: sendTo || "whatsapp", imageFilename: imageFilename || null };
  scheduleQueue.push(entry);
  scheduleQueue.sort((a, b) => new Date(a.fireAt) - new Date(b.fireAt));
  saveSchedules();
  armScheduleEntry(entry);

  console.log(`[SCHEDULE] Queued ${testOnly ? "test" : "broadcast"} for ${fireAt.toISOString()} — ${scheduleQueue.length} total queued`);
  res.json({ scheduled: true, id, fireAt: entry.fireAt, queueLength: scheduleQueue.length });
});

// Sample CSV download
app.get("/sample-schedule.csv", (req, res) => {
  const csv = [
    "label,date,time,message",
    '"Day 24 – Myth Buster",24/07/2026,10:30 AM,"🚀 Day 24 of 30 | Your motivational message here..."',
    '"Day 25 – POTD",25/07/2026,09:00 AM,"Your next broadcast message here..."',
  ].join("\r\n");
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", 'attachment; filename="schedule-template.csv"');
  res.send(csv);
});

// Bulk schedule from CSV import
app.post("/api/schedule-bulk", (req, res) => {
  const { entries } = req.body;
  if (!Array.isArray(entries) || entries.length === 0) {
    return res.status(400).json({ error: "No entries provided." });
  }

  const now = new Date();
  const results = [];

  for (const raw of entries) {
    const { label, message, fireAt: fireAtStr } = raw;

    if (!message || !message.trim()) {
      results.push({ ok: false, error: "Message is empty." });
      continue;
    }

    const entryNeedsWhatsapp = !raw.sendTo || raw.sendTo === "whatsapp" || raw.sendTo === "both";
    if (entryNeedsWhatsapp && !WHAPI_TOKEN) {
      results.push({ ok: false, error: "WHAPI_TOKEN is not set — cannot schedule WhatsApp broadcasts." });
      continue;
    }

    const fireAt = new Date(fireAtStr);
    if (isNaN(fireAt.getTime()) || fireAt <= now) {
      results.push({ ok: false, error: "Scheduled time must be in the future." });
      continue;
    }

    if (scheduleQueue.length >= MAX_SCHEDULE_QUEUE) {
      results.push({ ok: false, error: `Queue is full (max ${MAX_SCHEDULE_QUEUE}). Cancel an existing entry first.` });
      continue;
    }

    const id = `sched-${fireAt.toISOString().replace(/[:.]/g, "-")}`;
    if (scheduleQueue.find((e) => e.id === id)) {
      results.push({ ok: false, error: "Another broadcast is already scheduled for that exact minute." });
      continue;
    }

    const entry = {
      id,
      fireAt: fireAt.toISOString(),
      label: (label || "").trim() || defaultLabel(false, fireAt),
      message: message.trim(),
      testOnly: false,
      sendTo: raw.sendTo || "whatsapp",
    };
    scheduleQueue.push(entry);
    scheduleQueue.sort((a, b) => new Date(a.fireAt) - new Date(b.fireAt));
    saveSchedules();
    armScheduleEntry(entry);
    results.push({ ok: true, id, fireAt: entry.fireAt, label: entry.label });
    console.log(`[SCHEDULE] Bulk-queued broadcast for ${entry.fireAt}`);
  }

  const scheduled = results.filter((r) => r.ok).length;
  res.json({ results, scheduled, skipped: entries.length - scheduled });
});

// ---- App settings ----
app.get("/api/settings", (req, res) => {
  const url = appSettings.discordWebhookUrl || "";
  res.json({
    hasDiscordWebhook: !!url,
    discordWebhookMasked: url ? ("•".repeat(Math.max(0, url.length - 10)) + url.slice(-10)) : "",
  });
});

app.post("/api/settings", (req, res) => {
  const { discordWebhookUrl } = req.body;
  const trimmed = (discordWebhookUrl || "").trim();
  if (trimmed && !trimmed.startsWith("https://discord.com/api/webhooks/")) {
    return res.status(400).json({ error: "Invalid URL — must start with https://discord.com/api/webhooks/" });
  }
  saveAppSettings({ ...appSettings, discordWebhookUrl: trimmed });
  res.json({ saved: true, hasDiscordWebhook: !!trimmed });
});

app.post("/api/cancel-schedule", (req, res) => {
  const { id } = req.body;
  if (!id) {
    return res.status(400).json({ error: "Provide the id of the schedule to cancel." });
  }
  const entry = scheduleQueue.find((e) => e.id === id);
  if (!entry) {
    return res.status(404).json({ error: "Schedule not found (it may have already fired or been cancelled)." });
  }
  cancelScheduleEntry(id);
  console.log(`[SCHEDULE] Cancelled schedule ${id}`);
  res.json({ cancelled: true });
});

app.post("/api/stop", (req, res) => {
  job.stopRequested = true;
  res.json({ stopping: true });
});

const retryingGroups = new Set(); // guards against double-clicks sending twice

app.post("/api/retry/:groupId", async (req, res) => {
  if (job.running) {
    return res.status(409).json({ error: "A job is already running." });
  }

  const { groupId } = req.params;
  const isDiscord = groupId === "discord";
  if (!isDiscord && !WHAPI_TOKEN) {
    return res.status(500).json({ error: "WHAPI_TOKEN is not set." });
  }
  if (retryingGroups.has(groupId)) {
    return res.status(409).json({ error: "A retry for that group is already in progress." });
  }
  const entry = job.log.find((e) => e.groupId === groupId && (e.status === "PENDING" || e.status === "FAILED"));
  if (!entry) {
    return res.status(404).json({ error: "No PENDING or FAILED entry found for that group." });
  }

  retryingGroups.add(groupId);
  try {
    const wasFailed = entry.status === "FAILED";
    let ok;
    if (isDiscord) {
      const d = await sendDiscordMessage(job.message, job.imageFilename || null);
      ok = d.ok;
      entry.response = d.error || d.body || "";
      job.discordSent = ok;
    } else {
      const result = await sendWhapiMessage(groupId, job.message, job.imageFilename || null);
      ok = result.code === 200;
      entry.response = result.body;
      if (ok) {
        try {
          const parsed = JSON.parse(result.body);
          if (parsed.message && parsed.message.id) entry.msgId = parsed.message.id;
        } catch (e) {}
      }
      if (wasFailed) job.failedCount = Math.max(0, job.failedCount - 1);
      if (ok) job.sentCount++;
      else job.failedCount++;
    }
    entry.status = ok ? "SENT" : "FAILED";
    entry.timestamp = new Date().toISOString();

    saveState(job);
    syncArchivedRun();
    res.json({ status: entry.status });
  } finally {
    retryingGroups.delete(groupId);
  }
});

// After a retry/skip on a finished run, refresh its copy in history so the
// archived report matches what was actually sent.
function syncArchivedRun() {
  if (!job.startedAt || !job.finishedAt) return;
  const id = job.startedAt.replace(/[:.]/g, "-");
  const h = history.find((x) => x.id === id);
  if (!h) return;
  Object.assign(h, { sentCount: job.sentCount, failedCount: job.failedCount, discordSent: job.discordSent ?? null, log: job.log });
  saveHistory();
}

app.post("/api/skip/:groupId", (req, res) => {
  const { groupId } = req.params;
  const entry = job.log.find((e) => e.groupId === groupId && e.status === "PENDING");
  if (!entry) {
    return res.status(404).json({ error: "No PENDING entry found for that group." });
  }

  entry.status = "SKIPPED";
  entry.timestamp = new Date().toISOString();
  saveState(job);
  syncArchivedRun();
  res.json({ status: "SKIPPED" });
});

app.get("/api/history", (req, res) => {
  // Return summaries only — no full log in the list
  res.json(history.map(({ id, label, startedAt, finishedAt, testOnly, sendTo, discordSent, total, sentCount, failedCount, deliveredCount, readCount, message }) => ({
    id, label, startedAt, finishedAt, testOnly, total, sentCount, failedCount,
    sendTo: sendTo || "whatsapp",
    discordSent: discordSent ?? null,
    message: message || "", // needed by the "Resend" button
    deliveredCount: deliveredCount || 0,
    readCount: readCount || 0,
    messagePreview: (message || "").slice(0, 80),
  })));
});

app.get("/api/history/:id/log", (req, res) => {
  const entry = history.find((h) => h.id === req.params.id);
  if (!entry) return res.status(404).json({ error: "Run not found." });
  res.json(entry);
});

app.get("/api/history/:id/report.csv", (req, res) => {
  const entry = history.find((h) => h.id === req.params.id);
  if (!entry) return res.status(404).json({ error: "Run not found." });
  const rows = [["College/Group", "Group ID", "Status", "Timestamp", "Response"]];
  for (const e of entry.log) {
    rows.push([e.name, e.groupId, e.status, e.timestamp, (e.response || "").replace(/\n/g, " ")]);
  }
  const csv = rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\n");
  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", `attachment; filename=whapi_report_${req.params.id}.csv`);
  res.send(csv);
});

// ---- Whapi webhook: receives delivery/read status updates ----
function sumUnique(log, field) {
  const set = new Set();
  for (const e of log || []) {
    for (const v of e[field] || []) set.add(e.groupId + ":" + v);
  }
  return set.size;
}

app.post("/api/webhook/whapi", (req, res) => {
  const statuses = (req.body && req.body.statuses) || [];

  for (const s of statuses) {
    const { id, status, viewer_id, recipient_id } = s || {};
    if (!id || !status) continue;
    const st = status.toLowerCase();
    if (st !== "delivered" && st !== "read") continue;

    const viewer = viewer_id || recipient_id;
    if (!viewer) continue;

    const upgrade = (logEntry, parent, save) => {
      logEntry.deliveredViewers = logEntry.deliveredViewers || [];
      logEntry.readViewers = logEntry.readViewers || [];

      let changed = false;
      if (!logEntry.deliveredViewers.includes(viewer)) {
        logEntry.deliveredViewers.push(viewer);
        changed = true;
      }
      if (st === "read" && !logEntry.readViewers.includes(viewer)) {
        logEntry.readViewers.push(viewer);
        changed = true;
      }

      if (changed) {
        parent.deliveredCount = sumUnique(parent.log, "deliveredViewers");
        parent.readCount = sumUnique(parent.log, "readViewers");
        save();
      }
      return changed;
    };

    let found = false;
    for (const hist of history) {
      if (!hist.log) continue;
      const he = hist.log.find((e) => e.msgId === id);
      if (he) { upgrade(he, hist, () => saveHistory()); found = true; break; }
    }
    if (!found) {
      const live = (job.log || []).find((e) => e.msgId === id);
      if (live) upgrade(live, job, () => saveState(job));
      else console.log(`[WEBHOOK] Unknown msgId: ${id}`);
    }
  }

  res.sendStatus(200);
});

app.get("/api/report.csv", (req, res) => {
  const rows = [["College/Group", "Group ID", "Status", "Timestamp", "Response"]];
  for (const entry of job.log) {
    rows.push([entry.name, entry.groupId, entry.status, entry.timestamp, (entry.response || "").replace(/\n/g, " ")]);
  }
  const csv = rows
    .map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(","))
    .join("\n");

  res.setHeader("Content-Type", "text/csv");
  res.setHeader("Content-Disposition", "attachment; filename=whapi_report.csv");
  res.send(csv);
});

init().catch((e) => { console.error("Fatal init error:", e); process.exit(1); });
