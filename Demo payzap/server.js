/**
 * PayZap WebSocket + SMS + Email OTP Server
 * - Real SMS via Twilio
 * - Real Email via Gmail (Nodemailer)
 * - WebSocket relay for cross-device payments
 * - Phone registry + lookup
 */

require('dotenv').config();
const http = require('http');
const https = require('https');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;

// ══════════════════════════════════════════════════
// SMS CONFIG — Twilio
// ══════════════════════════════════════════════════
const TWILIO = {
  enabled: process.env.TWILIO_ENABLED === 'true',
  accountSid: process.env.TWILIO_SID || '',
  authToken: process.env.TWILIO_TOKEN || '',
  from: process.env.TWILIO_FROM || '',
};

// ══════════════════════════════════════════════════
// EMAIL CONFIG — Gmail via Nodemailer
// ══════════════════════════════════════════════════
const EMAIL_CFG = {
  enabled: process.env.EMAIL_ENABLED === 'true',
  user: process.env.EMAIL_USER || '',   // your Gmail address
  pass: process.env.EMAIL_PASS || '',   // Gmail App Password (not your real password)
  from: process.env.EMAIL_FROM || 'PayZap <noreply@payzap.app>',
};

// Lazy-load nodemailer only if email is enabled
let transporter = null;
function getMailer() {
  if (!transporter && EMAIL_CFG.enabled) {
    const nodemailer = require('nodemailer');
    transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: EMAIL_CFG.user, pass: EMAIL_CFG.pass },
    });
  }
  return transporter;
}

// ══════════════════════════════════════════════════

// OTP store: phone/email → { otp, expiry }
const otpStore = new Map();
// User registry: phone → { name, publicKeyHex }
const registry = new Map();
// Online clients: phone → WebSocket
const clients = new Map();

// ── OTP Helpers ─────────────────────────────────
function generateOTP() {
  return String(Math.floor(1000 + Math.random() * 9000));
}

// Send SMS via Twilio
async function sendSMS(phone, otp) {
  const message = `Your PayZap OTP is ${otp}. Valid for 10 minutes. Do not share with anyone.`;

  if (!TWILIO.enabled) {
    console.log(`\n📱 [DEMO SMS] +91${phone} → ${otp}\n`);
    return { ok: true, demo: true, otp };
  }

  return new Promise((resolve, reject) => {
    const body = new URLSearchParams({
      To: '+91' + phone,
      From: TWILIO.from,
      Body: message,
    }).toString();

    const auth = Buffer.from(`${TWILIO.accountSid}:${TWILIO.authToken}`).toString('base64');
    const req = https.request({
      hostname: 'api.twilio.com',
      path: `/2010-04-01/Accounts/${TWILIO.accountSid}/Messages.json`,
      method: 'POST',
      headers: {
        'Authorization': `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(body),
      },
    }, (res) => {
      let data = '';
      res.on('data', d => data += d);
      res.on('end', () => {
        try {
          const json = JSON.parse(data);
          if (res.statusCode === 201) resolve({ ok: true });
          else reject(new Error(json.message || `Twilio error ${res.statusCode}`));
        } catch { reject(new Error('Twilio parse error')); }
      });
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

// Send Email via Gmail
async function sendEmail(email, otp) {
  const mailer = getMailer();

  if (!mailer) {
    console.log(`\n📧 [DEMO EMAIL] ${email} → ${otp}\n`);
    return { ok: true, demo: true, otp };
  }

  await mailer.sendMail({
    from: EMAIL_CFG.from,
    to: email,
    subject: `${otp} is your PayZap OTP`,
    html: `
      <div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;background:#F5F6FA;border-radius:16px">
        <div style="text-align:center;margin-bottom:24px">
          <div style="display:inline-block;background:linear-gradient(135deg,#4F46E5,#7C3AED);border-radius:14px;padding:12px 20px">
            <span style="font-size:22px;font-weight:900;color:#fff;letter-spacing:-1px">PayZap</span>
          </div>
        </div>
        <div style="background:#fff;border-radius:12px;padding:28px 24px;text-align:center;box-shadow:0 2px 12px rgba(0,0,0,.06)">
          <p style="color:#6B7280;font-size:14px;margin:0 0 16px">Your OTP for PayZap verification</p>
          <div style="font-size:48px;font-weight:900;letter-spacing:12px;color:#4F46E5;font-family:monospace;margin:0 0 16px">${otp}</div>
          <p style="color:#9CA3AF;font-size:13px;margin:0">Valid for <strong>10 minutes</strong>. Do not share with anyone.</p>
        </div>
        <p style="color:#9CA3AF;font-size:12px;text-align:center;margin-top:20px">If you didn't request this, ignore this email.</p>
      </div>
    `,
  });

  return { ok: true };
}

// ── HTTP Server ──────────────────────────────────
const server = http.createServer(async (req, res) => {
  const headers = {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };

  if (req.method === 'OPTIONS') { res.writeHead(204, headers); res.end(); return; }

  const getBody = () => new Promise(resolve => {
    let b = '';
    req.on('data', d => b += d);
    req.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve({}); } });
  });

  // ── POST /send-otp  (SMS to phone number) ────
  if (req.url === '/send-otp' && req.method === 'POST') {
    const { phone } = await getBody();
    if (!phone || !/^\d{10}$/.test(phone)) {
      res.writeHead(400, headers);
      res.end(JSON.stringify({ ok: false, error: 'Invalid phone number' }));
      return;
    }
    const otp = generateOTP();
    otpStore.set('phone:' + phone, { otp, expiry: Date.now() + 10 * 60 * 1000 });
    try {
      const result = await sendSMS(phone, otp);
      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, demo: result.demo || false, ...(result.demo ? { otp } : {}) }));
    } catch (e) {
      console.error('SMS error:', e.message);
      res.writeHead(500, headers);
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // ── POST /send-email-otp  (OTP to email) ─────
  if (req.url === '/send-email-otp' && req.method === 'POST') {
    const { email } = await getBody();
    if (!email || !email.includes('@')) {
      res.writeHead(400, headers);
      res.end(JSON.stringify({ ok: false, error: 'Invalid email address' }));
      return;
    }
    const otp = generateOTP();
    otpStore.set('email:' + email, { otp, expiry: Date.now() + 10 * 60 * 1000 });
    try {
      const result = await sendEmail(email, otp);
      res.writeHead(200, headers);
      res.end(JSON.stringify({ ok: true, demo: result.demo || false, ...(result.demo ? { otp } : {}) }));
    } catch (e) {
      console.error('Email error:', e.message);
      res.writeHead(500, headers);
      res.end(JSON.stringify({ ok: false, error: e.message }));
    }
    return;
  }

  // ── POST /verify-otp ─────────────────────────
  if (req.url === '/verify-otp' && req.method === 'POST') {
    const { phone, email, otp } = await getBody();
    const key = phone ? 'phone:' + phone : 'email:' + email;
    const stored = otpStore.get(key);
    if (!stored) {
      res.writeHead(400, headers);
      res.end(JSON.stringify({ ok: false, error: 'No OTP found — request a new one' }));
      return;
    }
    if (Date.now() > stored.expiry) {
      otpStore.delete(key);
      res.writeHead(400, headers);
      res.end(JSON.stringify({ ok: false, error: 'OTP expired — request a new one' }));
      return;
    }
    if (stored.otp !== otp) {
      res.writeHead(400, headers);
      res.end(JSON.stringify({ ok: false, error: 'Incorrect OTP' }));
      return;
    }
    otpStore.delete(key);
    res.writeHead(200, headers);
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // ── GET /lookup/:phone ────────────────────────
  const lm = req.url.match(/^\/lookup\/(\d{10})$/);
  if (lm) {
    const u = registry.get(lm[1]);
    res.writeHead(u ? 200 : 404, headers);
    res.end(JSON.stringify(u ? { found: true, phone: lm[1], name: u.name } : { found: false }));
    return;
  }

  // ── POST /lookup-many ─────────────────────────
  if (req.url === '/lookup-many' && req.method === 'POST') {
    const { phones } = await getBody();
    const results = {};
    (phones || []).forEach(p => {
      const u = registry.get(p);
      results[p] = u ? { found: true, name: u.name } : { found: false };
    });
    res.writeHead(200, headers);
    res.end(JSON.stringify(results));
    return;
  }

  // ── Health ────────────────────────────────────
  if (req.url === '/health') {
    res.writeHead(200, headers);
    res.end(JSON.stringify({
      status: 'ok', online: clients.size, registered: registry.size,
      sms: TWILIO.enabled ? 'twilio' : 'demo',
      email: EMAIL_CFG.enabled ? 'gmail' : 'demo',
    }));
    return;
  }

  res.writeHead(404, headers); res.end('{}');
});

// ── WebSocket ────────────────────────────────────
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  let phone = null;

  ws.on('message', (data) => {
    let msg; try { msg = JSON.parse(data); } catch { return; }

    if (msg.t === 'REG') {
      phone = msg.phone;
      clients.set(phone, ws);
      if (msg.name) registry.set(phone, { name: msg.name, publicKeyHex: msg.publicKeyHex || '' });
      console.log(`[REG] ${phone} (${msg.name || '?'}) online:${clients.size}`);
      ws.send(JSON.stringify({ t: 'REG_OK', phone, online: [...clients.keys()].filter(p => p !== phone) }));
      broadcast({ t: 'ONLINE', list: [...clients.keys()] });
      return;
    }

    if (msg.t === 'LOOKUP') {
      const u = registry.get(msg.phone);
      ws.send(JSON.stringify({ t: 'LOOKUP_RESULT', phone: msg.phone, found: !!u, name: u ? u.name : null }));
      return;
    }

    if (msg.t === 'A') {
      wss.clients.forEach(c => { if (c !== ws && c.readyState === 1) c.send(JSON.stringify(msg)); });
      return;
    }

    if (msg.to) {
      const target = clients.get(msg.to);
      if (target?.readyState === 1) {
        target.send(JSON.stringify(msg));
      } else {
        ws.send(JSON.stringify({
          t: 'ERR',
          reason: registry.has(msg.to) ? 'offline' : 'not_registered',
          phone: msg.to,
          msg: registry.has(msg.to) ? `${msg.to} is offline` : `${msg.to} is not on PayZap`,
        }));
      }
    }
  });

  ws.on('close', () => {
    if (phone) { clients.delete(phone); broadcast({ t: 'ONLINE', list: [...clients.keys()] }); }
  });

  ws.on('error', e => console.error('WS error:', e.message));
});

function broadcast(msg) {
  const d = JSON.stringify(msg);
  wss.clients.forEach(c => { if (c.readyState === 1) c.send(d); });
}

server.listen(PORT, () => {
  console.log(`\n🚀 PayZap server on port ${PORT}`);
  console.log(`   SMS:   ${TWILIO.enabled ? '✓ Twilio' : '○ Demo (console)'}`);
  console.log(`   Email: ${EMAIL_CFG.enabled ? '✓ Gmail' : '○ Demo (console)'}`);
  console.log(`   Health: http://localhost:${PORT}/health\n`);
});
