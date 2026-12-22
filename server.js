import express from "express";
import path from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

const NORVION_CALLBACK_URL = process.env.NORVION_CALLBACK_URL || "";
const PORT = process.env.PORT || 3000;

// Rate limit: 30 requests per minute = 1 request every 2000ms
const DELAY_MS = 2000;
const ROTATE_EVERY = Math.max(1, Number(process.env.NORVION_ROTATE_EVERY || 10));

function parseCredPair(raw, slot) {
  const value = String(raw || "").trim();
  if (!value) return null;
  const sepIndex = value.indexOf(":");
  if (sepIndex <= 0) {
    console.warn(`[WARN] Malformed credential entry in ${slot} (expected account_id:secret_key)`);
    return null;
  }

  const accountId = value.slice(0, sepIndex).trim();
  const secretKey = value.slice(sepIndex + 1).trim();
  if (!accountId || !secretKey) {
    console.warn(`[WARN] Incomplete credential entry in ${slot}`);
    return null;
  }

  return { slot, accountId, secretKey };
}

function loadCredentialSets() {
  const sets = [];
  const seen = new Set();

  const addEntry = (entry) => {
    if (!entry) return;
    const dedupeKey = `${entry.accountId}:${entry.secretKey}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    sets.push(entry);
  };

  // 1. Numbered combined variables: NORVION_CRED_1, NORVION_CRED_2, ...
  const indices = Object.keys(process.env)
    .map((k) => k.match(/^NORVION_CRED_(\d+)$/))
    .filter(Boolean)
    .map((m) => Number(m[1]))
    .sort((a, b) => a - b);

  for (const idx of indices) {
    addEntry(parseCredPair(process.env[`NORVION_CRED_${idx}`], `cred#${idx}`));
  }

  // 2. Optional semicolon- or newline-delimited list: NORVION_CREDS="acc1:sk1;acc2:sk2"
  const bulkList = String(process.env.NORVION_CREDS || "")
    .split(/[\n;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  bulkList.forEach((raw, i) => {
    addEntry(parseCredPair(raw, `bulk#${i + 1}`));
  });

  return sets;
}

let credentialSets = loadCredentialSets();
let rotationIndex = 0;
let requestsOnCurrentSet = 0;
let totalDispatched = 0;

let currentJob = {
  id: null,
  status: "idle",
  total: 0,
  processed: 0,
  succeeded: 0,
  failed: 0,
  rotateEvery: ROTATE_EVERY,
  activeSlot: credentialSets[0]?.slot || "none",
  requestsOnCurrentSlot: 0,
  configuredSlots: credentialSets.length,
  startedAt: null,
  finishedAt: null,
  logs: [],
};

let stopRequested = false;

function addLog(level, message, meta = null) {
  const timestamp = new Date().toISOString();
  const entry = { timestamp, level, message, meta };

  const line = `[${timestamp}] [${level.toUpperCase()}] ${message}${meta ? " | " + JSON.stringify(meta) : ""}`;
  if (level === "error") console.error(line);
  else console.log(line);

  currentJob.logs.push(entry);
  if (currentJob.logs.length > 500) currentJob.logs.shift();
}

function getActiveCredentialSet(advanceIfDue = false) {
  credentialSets = loadCredentialSets();
  if (credentialSets.length === 0) return null;

  if (rotationIndex >= credentialSets.length) {
    rotationIndex = 0;
  }

  if (advanceIfDue && requestsOnCurrentSet >= ROTATE_EVERY) {
    const prevSlot = credentialSets[rotationIndex].slot;
    rotationIndex = (rotationIndex + 1) % credentialSets.length;
    requestsOnCurrentSet = 0;
    const next = credentialSets[rotationIndex];
    addLog(
      "info",
      `Rotated credentials after ${ROTATE_EVERY} requests: ${prevSlot} -> ${next.slot} (account: ${next.accountId})`
    );
  }

  return credentialSets[rotationIndex];
}

function normalizeKenyanPhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("254") && digits.length === 12) return digits;
  if (digits.startsWith("0") && digits.length === 10) return "254" + digits.slice(1);
  if ((digits.startsWith("7") || digits.startsWith("1")) && digits.length === 9) {
    return "254" + digits;
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendStkPush(cred, phone, amount, reference, callbackUrl) {
  const payload = {
    account_id: cred.accountId,
    secret_key: cred.secretKey,
    phone,
    amount,
    reference,
  };
  if (callbackUrl) payload.callback_url = callbackUrl;

  const res = await fetch("https://norvionsolution.com/v1/stkpush", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const rawText = await res.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    data = { raw: rawText };
  }

  return { ok: res.ok, status: res.status, data };
}

async function runBatch(phones, amount, referencePrefix, callbackUrl) {
  for (let i = 0; i < phones.length; i++) {
    if (stopRequested) {
      currentJob.status = "stopped";
      currentJob.finishedAt = new Date().toISOString();
      addLog("warn", `Batch stopped manually at ${i}/${phones.length}`);
      return;
    }

    const cred = getActiveCredentialSet(totalDispatched > 0);
    if (!cred) {
      currentJob.status = "stopped";
      addLog("error", "No valid NORVION_CRED_* pairs configured on Render.");
      return;
    }

    currentJob.activeSlot = cred.slot;
    currentJob.configuredSlots = credentialSets.length;

    const phone = phones[i];
    const reference = `${referencePrefix}-${i + 1}`.slice(0, 100);
    const step = `[${i + 1}/${phones.length}]`;

    try {
      const result = await sendStkPush(cred, phone, amount, reference, callbackUrl);
      currentJob.processed++;
      requestsOnCurrentSet++;
      totalDispatched++;
      currentJob.requestsOnCurrentSlot = requestsOnCurrentSet;

      if (result.ok) {
        currentJob.succeeded++;
        addLog("success", `${step} [${cred.slot} | ${cred.accountId}] Sent to ${phone} (KES ${amount}, ref: ${reference})`, {
          http: result.status,
          slotCount: `${requestsOnCurrentSet}/${ROTATE_EVERY}`,
          response: result.data,
        });
      } else {
        currentJob.failed++;
        addLog("error", `${step} [${cred.slot} | ${cred.accountId}] Rejected for ${phone} (HTTP ${result.status})`, {
          http: result.status,
          slotCount: `${requestsOnCurrentSet}/${ROTATE_EVERY}`,
          response: result.data,
        });
      }
    } catch (err) {
      currentJob.processed++;
      currentJob.failed++;
      requestsOnCurrentSet++;
      totalDispatched++;
      currentJob.requestsOnCurrentSlot = requestsOnCurrentSet;
      addLog("error", `${step} [${cred.slot} | ${cred.accountId}] Network/Fetch error for ${phone}: ${err.message}`);
    }

    if (i < phones.length - 1 && !stopRequested) {
      await sleep(DELAY_MS);
    }
  }

  currentJob.status = "completed";
  currentJob.finishedAt = new Date().toISOString();
  addLog(
    "info",
    `Batch completed: ${currentJob.succeeded} succeeded, ${currentJob.failed} failed out of ${currentJob.total}`
  );
}

app.get("/health", (_req, res) => {
  const slots = loadCredentialSets();
  res.status(200).json({
    ok: true,
    status: currentJob.status,
    configuredSlots: slots.length,
    activeSlot: currentJob.activeSlot,
  });
});

app.get("/api/status", (_req, res) => {
  const slots = loadCredentialSets();
  res.json({
    ...currentJob,
    rotateEvery: ROTATE_EVERY,
    configuredSlots: slots.length,
    requestsOnCurrentSlot: requestsOnCurrentSet,
  });
});

app.post("/api/stop", (_req, res) => {
  if (currentJob.status !== "running") {
    return res.status(400).json({ error: "No batch is currently running." });
  }
  stopRequested = true;
  addLog("warn", "Stop requested by user...");
  res.json({ ok: true, message: "Stopping after current request..." });
});

app.post("/api/start", (req, res) => {
  if (currentJob.status === "running") {
    return res.status(409).json({ error: "A batch is already running. Wait or stop it first." });
  }

  const sets = loadCredentialSets();
  if (sets.length === 0) {
    addLog("error", "No valid NORVION_CRED_* environment variables found.");
    return res.status(500).json({ error: "Configure NORVION_CRED_1 (account_id:secret_key) on Render." });
  }

  const rawList = String(req.body.phones || "")
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  const validPhones = [];
  const invalidPhones = [];
  for (const item of rawList) {
    const normalized = normalizeKenyanPhone(item);
    if (normalized) validPhones.push(normalized);
    else invalidPhones.push(item);
  }

  const amount = Number(req.body.amount);
  const referencePrefix = String(req.body.reference || "INV").trim().slice(0, 80);
  const callbackUrl = String(req.body.callback_url || NORVION_CALLBACK_URL || "").trim();

  if (validPhones.length === 0) {
    return res.status(400).json({ error: "No valid Kenyan phone numbers found." });
  }
  if (!Number.isInteger(amount) || amount < 1 || amount > 250000) {
    return res.status(400).json({ error: "Amount must be a whole number between 1 and 250000." });
  }

  stopRequested = false;
  const active = getActiveCredentialSet(false);
  currentJob = {
    id: Date.now().toString(),
    status: "running",
    total: validPhones.length,
    processed: 0,
    succeeded: 0,
    failed: 0,
    rotateEvery: ROTATE_EVERY,
    activeSlot: active.slot,
    requestsOnCurrentSlot: requestsOnCurrentSet,
    configuredSlots: sets.length,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    logs: [],
  };

  addLog(
    "info",
    `Starting batch ${currentJob.id}: ${validPhones.length} numbers, ${sets.length} credential pair(s), rotates every ${ROTATE_EVERY} requests`
  );
  if (invalidPhones.length > 0) {
    addLog("warn", `Skipped ${invalidPhones.length} invalid number(s)`, { invalidPhones });
  }

  runBatch(validPhones, amount, referencePrefix, callbackUrl);
  res.json({
    ok: true,
    jobId: currentJob.id,
    total: validPhones.length,
    skipped: invalidPhones.length,
  });
});

app.post("/mpesa/result", (req, res) => {
  addLog("info", "Received M-Pesa callback", req.body);
  res.status(200).json({ received: true });
});

app.listen(PORT, () => {
  const count = loadCredentialSets().length;
  console.log(`[STARTUP] Norvion STK bot on :${PORT} | Cred Pairs: ${count} | Rotate every: ${ROTATE_EVERY}`);
});
