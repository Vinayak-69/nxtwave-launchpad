const express = require("express");
const fs = require("fs");
const path = require("path");
const https = require("https");
const multer = require("multer");
const { Pool } = require("pg");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const GROUPS_PATH = path.join(__dirname, "data", "groups.json");
const UPLOADS_DIR    = path.join(__dirname, "public", "uploads");
const MAX_SCHEDULE_QUEUE = 5; // max pending scheduled entries at once
const DELAY_MS = 12000; // safe delay between sends, same as the original script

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

  // Re-arm schedule timers
  const now = Date.now();
  for (const entry of scheduleQueue) {
    const delay = new Date(entry.fireAt).getTime() - now;
    if (delay > 0) {
      setTimeout(() => fireScheduledEntry(entry), delay);
    }
  }

  // Auto-resume an interrupted broadcast
  if (wasInterrupted) {
    console.log("[STARTUP] Detected interrupted broadcast — auto-resuming...");
    job.autoResumed = true;
    setTimeout(() => runJob(job.currentIndex), 3000);
  }

  app.listen(5000, () => {
    console.log("Whapi dashboard running on port 5000");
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
app.post("/api/upload-image", upload.single("image"), (req, res) => {
  if (!req.file) return res.status(400).json({ error: "No image file received." });
  // Rename to give it a proper extension
  const ext = (req.file.originalname.match(/\.(jpe?g|png|gif|webp)$/i) || [])[0] || ".jpg";
  const newName = req.file.filename + ext;
  fs.renameSync(req.file.path, path.join(UPLOADS_DIR, newName));
  res.json({ filename: newName, url: `/uploads/${newName}` });
});

app.delete("/api/upload-image/:filename", (req, res) => {
  const { filename } = req.params;
  // Basic safety: no path traversal
  if (filename.includes("/") || filename.includes("\\") || filename.includes("..")) {
    return res.status(400).json({ error: "Invalid filename." });
  }
  const filePath = path.join(UPLOADS_DIR, filename);
  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  res.json({ deleted: true });
});

// ---- App settings (Discord webhook URL, etc.) ----
let appSettings = { discordWebhookUrl: "" };

function saveAppSettings(s) {
  appSettings = s;
  dbSet("settings", s);
}

// ---- Discord send ----
function sendDiscordMessage(text) {
  const url = appSettings.discordWebhookUrl;
  if (!url) return Promise.resolve({ ok: false, error: "No Discord webhook URL configured." });
  return new Promise((resolve) => {
    const payload = JSON.stringify({ content: text });
    let urlObj;
    try { urlObj = new URL(url); } catch (e) { return resolve({ ok: false, error: "Invalid webhook URL." }); }
    const options = {
      method: "POST",
      hostname: urlObj.hostname,
      path: urlObj.pathname + urlObj.search,
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) },
    };
    const req = https.request(options, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, code: res.statusCode, body }));
    });
    req.on("error", (err) => resolve({ ok: false, error: String(err) }));
    req.write(payload);
    req.end();
  });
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

function armScheduleEntry(entry) {
  const delay = new Date(entry.fireAt).getTime() - Date.now();
  if (delay <= 0) return false;
  scheduleTimers[entry.id] = setTimeout(() => fireScheduledEntry(entry.id), delay);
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

function sendWhapiMessage(groupId, message, imageFilename) {
  return new Promise((resolve) => {
    let payload, apiPath;
    if (imageFilename) {
      const imagePath = path.join(UPLOADS_DIR, imageFilename);
      let imageData;
      try {
        imageData = fs.readFileSync(imagePath);
      } catch (e) {
        return resolve({ code: 0, body: `Image file not found: ${imageFilename}` });
      }
      const ext = path.extname(imageFilename).toLowerCase().replace(".", "") || "jpeg";
      const mimeMap = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", webp: "image/webp" };
      const mime = mimeMap[ext] || "image/jpeg";
      const b64 = imageData.toString("base64");
      payload = JSON.stringify({
        to: groupId,
        media: `data:${mime};base64,${b64}`,
        caption: message,
      });
      apiPath = "/messages/image";
    } else {
      payload = JSON.stringify({ to: groupId, body: message });
      apiPath = "/messages/text";
    }

    const options = {
      method: "POST",
      hostname: "gate.whapi.cloud",
      path: apiPath,
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + WHAPI_TOKEN,
        "Content-Length": Buffer.byteLength(payload),
      },
    };

    const req = https.request(options, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => {
        resolve({ code: res.statusCode, body });
      });
    });

    req.on("error", (err) => {
      resolve({ code: 0, body: String(err) });
    });

    req.write(payload);
    req.end();
  });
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
    const dResult = await sendDiscordMessage(job.message);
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

app.post("/api/retry/:groupId", async (req, res) => {
  if (job.running) {
    return res.status(409).json({ error: "A job is already running." });
  }
  if (!WHAPI_TOKEN) {
    return res.status(500).json({ error: "WHAPI_TOKEN is not set." });
  }

  const { groupId } = req.params;
  const entry = job.log.find((e) => e.groupId === groupId && e.status === "PENDING");
  if (!entry) {
    return res.status(404).json({ error: "No PENDING entry found for that group." });
  }

  const result = await sendWhapiMessage(groupId, job.message);
  const ok = result.code === 200;

  entry.status = ok ? "SENT" : "FAILED";
  entry.response = result.body;
  entry.timestamp = new Date().toISOString();
  if (ok) {
    job.sentCount++;
    try {
      const parsed = JSON.parse(result.body);
      if (parsed.message && parsed.message.id) entry.msgId = parsed.message.id;
    } catch (e) {}
  } else {
    job.failedCount++;
  }

  saveState(job);
  res.json({ status: entry.status });
});

app.post("/api/skip/:groupId", (req, res) => {
  const { groupId } = req.params;
  const entry = job.log.find((e) => e.groupId === groupId && e.status === "PENDING");
  if (!entry) {
    return res.status(404).json({ error: "No PENDING entry found for that group." });
  }

  entry.status = "SKIPPED";
  entry.timestamp = new Date().toISOString();
  saveState(job);
  res.json({ status: "SKIPPED" });
});

app.get("/api/history", (req, res) => {
  // Return summaries only — no full log in the list
  res.json(history.map(({ id, label, startedAt, finishedAt, testOnly, total, sentCount, failedCount, deliveredCount, readCount, message }) => ({
    id, label, startedAt, finishedAt, testOnly, total, sentCount, failedCount,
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
