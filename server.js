require('dotenv').config();
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const NORVION_API_URL = process.env.NORVION_API_URL || 'https://norvionsolution.com/v1/wallet/deposit';
const NORVION_WALLET_ID = process.env.NORVION_WALLET_ID || '';
const NORVION_WALLET_SECRET = process.env.NORVION_WALLET_SECRET || '';
const PHONE_FORMAT = (process.env.PHONE_FORMAT || '254').trim(); // '254' or '07'
const DEFAULT_DELAY_MS = parseInt(process.env.REQUEST_DELAY_MS || '1500', 10);

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Structured logger so Render Logs capture every step cleanly
function logEvent(level, message, meta = {}) {
  const entry = {
    timestamp: new Date().toISOString(),
    level,
    message,
    ...meta,
  };
  if (level === 'ERROR') {
    console.error(JSON.stringify(entry));
  } else {
    console.log(JSON.stringify(entry));
  }
}

// Health check endpoint (useful for Render & UptimeRobot)
app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'ok',
    uptime: process.uptime(),
    timestamp: new Date().toISOString(),
    configured: Boolean(NORVION_WALLET_ID && NORVION_WALLET_SECRET),
  });
});

// Normalize and validate Kenyan numbers starting with 254 (e.g., 2547XXXXXXXX or 2541XXXXXXXX)
function normalizeAndValidatePhone(raw) {
  const cleaned = String(raw || '').replace(/\s+|\+|-/g, '');
  if (!/^254(7|1)\d{8}$/.test(cleaned)) {
    return { valid: false, error: 'Must start with 254 followed by 9 digits (e.g. 254712345678)' };
  }
  const formatted = PHONE_FORMAT === '07' ? '0' + cleaned.slice(3) : cleaned;
  return { valid: true, normalized: cleaned, payloadPhone: formatted };
}

// Single STK push endpoint (called sequentially by the UI or directly via API)
app.post('/api/stk-push', async (req, res) => {
  const { phone, amount, referencePrefix, index } = req.body || {};

  if (!NORVION_WALLET_ID || !NORVION_WALLET_SECRET) {
    logEvent('ERROR', 'Missing Norvion credentials in environment variables');
    return res.status(500).json({
      success: false,
      error: 'Server misconfigured: NORVION_WALLET_ID or NORVION_WALLET_SECRET is missing.',
    });
  }

  const phoneCheck = normalizeAndValidatePhone(phone);
  if (!phoneCheck.valid) {
    logEvent('WARN', 'Invalid phone rejected', { phone, reason: phoneCheck.error });
    return res.status(400).json({
      success: false,
      phone,
      error: phoneCheck.error,
    });
  }

  const numericAmount = Number(amount);
  if (!numericAmount || numericAmount <= 0) {
    logEvent('WARN', 'Invalid amount rejected', { phone: phoneCheck.normalized, amount });
    return res.status(400).json({
      success: false,
      phone: phoneCheck.normalized,
      error: 'Amount must be greater than 0',
    });
  }

  const prefix = (referencePrefix || 'TOPUP').replace(/[^a-zA-Z0-9_-]/g, '');
  const reference = `${prefix}-${Date.now()}-${index || Math.floor(1000 + Math.random() * 9000)}`;

  const payload = {
    phone: phoneCheck.payloadPhone,
    amount: numericAmount,
    reference,
  };

  logEvent('INFO', 'Initiating STK push request', {
    url: NORVION_API_URL,
    phone: phoneCheck.normalized,
    payloadPhone: phoneCheck.payloadPhone,
    amount: numericAmount,
    reference,
  });

  try {
    const upstreamRes = await fetch(NORVION_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Wallet-Id': NORVION_WALLET_ID,
        'X-Wallet-Secret': NORVION_WALLET_SECRET,
      },
      body: JSON.stringify(payload),
    });

    const rawText = await upstreamRes.text();
    let parsedBody;
    try {
      parsedBody = JSON.parse(rawText);
    } catch {
      parsedBody = { raw: rawText };
    }

    if (!upstreamRes.ok) {
      logEvent('ERROR', 'Norvion API returned error status', {
        status: upstreamRes.status,
        phone: phoneCheck.normalized,
        reference,
        response: parsedBody,
      });
      return res.status(upstreamRes.status).json({
        success: false,
        phone: phoneCheck.normalized,
        reference,
        status: upstreamRes.status,
        error: parsedBody.message || parsedBody.error || `HTTP ${upstreamRes.status}`,
        details: parsedBody,
      });
    }

    logEvent('INFO', 'STK push accepted by Norvion API', {
      status: upstreamRes.status,
      phone: phoneCheck.normalized,
      reference,
      response: parsedBody,
    });

    return res.status(200).json({
      success: true,
      phone: phoneCheck.normalized,
      reference,
      status: upstreamRes.status,
      data: parsedBody,
    });
  } catch (err) {
    logEvent('ERROR', 'Network/fetch failure calling Norvion API', {
      phone: phoneCheck.normalized,
      reference,
      errorName: err.name,
      errorMessage: err.message,
      stack: err.stack,
    });

    return res.status(502).json({
      success: false,
      phone: phoneCheck.normalized,
      reference,
      error: `Network error: ${err.message}`,
    });
  }
});

// Optional server-side bulk endpoint (processes sequentially with delay and logs summary)
app.post('/api/stk-push/bulk', async (req, res) => {
  const { phones, amount, referencePrefix, delayMs } = req.body || {};

  if (!Array.isArray(phones) || phones.length === 0) {
    return res.status(400).json({ success: false, error: 'phones array is required' });
  }

  const waitMs = Math.max(250, Number(delayMs) || DEFAULT_DELAY_MS);
  logEvent('INFO', 'Starting server-side bulk STK push batch', {
    count: phones.length,
    amount,
    delayMs: waitMs,
  });

  const results = [];
  for (let i = 0; i < phones.length; i++) {
    const rawPhone = phones[i];
    const check = normalizeAndValidatePhone(rawPhone);
    if (!check.valid) {
      logEvent('WARN', 'Skipping invalid number in bulk batch', { rawPhone, reason: check.error });
      results.push({ phone: rawPhone, success: false, error: check.error });
      continue;
    }

    const prefix = (referencePrefix || 'BULK').replace(/[^a-zA-Z0-9_-]/g, '');
    const reference = `${prefix}-${Date.now()}-${i + 1}`;

    try {
      const response = await fetch(NORVION_API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Wallet-Id': NORVION_WALLET_ID,
          'X-Wallet-Secret': NORVION_WALLET_SECRET,
        },
        body: JSON.stringify({
          phone: check.payloadPhone,
          amount: Number(amount),
          reference,
        }),
      });

      const rawText = await response.text();
      let data;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = { raw: rawText };
      }

      if (response.ok) {
        logEvent('INFO', 'Bulk item STK sent', { index: i + 1, phone: check.normalized, reference, data });
        results.push({ phone: check.normalized, reference, success: true, status: response.status, data });
      } else {
        logEvent('ERROR', 'Bulk item STK failed', { index: i + 1, phone: check.normalized, reference, status: response.status, data });
        results.push({ phone: check.normalized, reference, success: false, status: response.status, error: data.message || data.error || `HTTP ${response.status}`, data });
      }
    } catch (err) {
      logEvent('ERROR', 'Bulk item network exception', { index: i + 1, phone: check.normalized, reference, error: err.message });
      results.push({ phone: check.normalized, reference, success: false, error: err.message });
    }

    if (i < phones.length - 1) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  const succeeded = results.filter((r) => r.success).length;
  const failed = results.length - succeeded;
  logEvent('INFO', 'Completed bulk STK push batch', { total: results.length, succeeded, failed });

  return res.json({ total: results.length, succeeded, failed, results });
});

// Webhook receiver in case you configure Norvion callbacks to point to /webhook/norvion
app.post('/webhook/norvion', (req, res) => {
  logEvent('INFO', 'Received Norvion webhook callback', {
    headers: req.headers,
    body: req.body,
  });
  res.status(200).json({ received: true });
});

app.listen(PORT, () => {
  logEvent('INFO', `Norvion STK Bot server running on port ${PORT}`, {
    apiUrl: NORVION_API_URL,
    walletIdConfigured: Boolean(NORVION_WALLET_ID),
    walletSecretConfigured: Boolean(NORVION_WALLET_SECRET),
    phoneFormat: PHONE_FORMAT,
  });
});
