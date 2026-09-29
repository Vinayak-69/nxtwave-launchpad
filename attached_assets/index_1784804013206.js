const express = require("express");
const fs = require("fs");
const path = require("path");
const https = require("https");

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const GROUPS_PATH = path.join(__dirname, "data", "groups.json");
const STATE_PATH = path.join(__dirname, "data", "state.json");
const DELAY_MS = 12000; // safe delay between sends, same as the original script

// ---- Whapi token: set this in Replit's Secrets tab as WHAPI_TOKEN ----
// Never hardcode the token in this file.
const WHAPI_TOKEN = process.env.WHAPI_TOKEN;

function loadGroups() {
  return JSON.parse(fs.readFileSync(GROUPS_PATH, "utf8"));
}

function loadState() {
  if (fs.existsSync(STATE_PATH)) {
    try {
      return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
    } catch (e) {
      // fall through to default
    }
  }
  return null;
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
}

// In-memory job status, mirrored to disk so a restart can show/resume the last run
let job = loadState() || {
  running: false,
  stopRequested: false,
  message: "",
  testOnly: false,
  total: 0,
  currentIndex: 0,
  sentCount: 0,
  failedCount: 0,
  startedAt: null,
  finishedAt: null,
  log: [], // { name, groupId, status, timestamp, response }
};
job.running = false; // never resume as "running" after a restart
job.stopRequested = false;

function sendWhapiMessage(groupId, message) {
  return new Promise((resolve) => {
    const payload = JSON.stringify({ to: groupId, body: message });
    const options = {
      method: "POST",
      hostname: "gate.whapi.cloud",
      path: "/messages/text",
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
  const groups = job.testOnly
    ? allGroups.filter((g) => g.name === "Whapi Testing")
    : allGroups.filter((g) => g.name !== "Whapi Testing");

  job.total = groups.length;
  job.running = true;
  job.stopRequested = false;
  job.startedAt = new Date().toISOString();
  job.finishedAt = null;
  saveState(job);

  for (let i = job.currentIndex; i < groups.length; i++) {
    if (job.stopRequested) break;

    const g = groups[i];
    const result = await sendWhapiMessage(g.groupId, job.message);
    const ok = result.code === 200;

    job.log.push({
      name: g.name,
      groupId: g.groupId,
      status: ok ? "SENT" : "FAILED",
      timestamp: new Date().toISOString(),
      response: result.body,
    });

    if (ok) job.sentCount++;
    else job.failedCount++;

    job.currentIndex = i + 1;
    saveState(job);

    if (i < groups.length - 1 && !job.stopRequested) {
      await sleep(DELAY_MS);
    }
  }

  job.running = false;
  job.finishedAt = new Date().toISOString();
  saveState(job);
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
  if (!WHAPI_TOKEN) {
    return res.status(500).json({
      error:
        "WHAPI_TOKEN is not set. Add it in Replit's Secrets tab before sending.",
    });
  }

  const { message, testOnly } = req.body;
  if (!message || !message.trim()) {
    return res.status(400).json({ error: "Message cannot be empty." });
  }

  // Fresh run
  job = {
    running: false,
    stopRequested: false,
    message,
    testOnly: !!testOnly,
    total: 0,
    currentIndex: 0,
    sentCount: 0,
    failedCount: 0,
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
  if (!WHAPI_TOKEN) {
    return res.status(500).json({
      error:
        "WHAPI_TOKEN is not set. Add it in Replit's Secrets tab before sending.",
    });
  }
  runJob();
  res.json({ resumed: true });
});

app.post("/api/stop", (req, res) => {
  job.stopRequested = true;
  res.json({ stopping: true });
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

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Whapi dashboard running on port ${PORT}`);
});
