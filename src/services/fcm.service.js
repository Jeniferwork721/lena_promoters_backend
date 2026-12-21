const fs = require('fs');
const https = require('https');
const jwt = require('jsonwebtoken');

let cachedSa = null;
let cachedToken = null;
let cachedTokenExp = 0;

function loadServiceAccount() {
  if (cachedSa) return cachedSa;
  const rawJson = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (rawJson) {
    try {
      cachedSa = JSON.parse(rawJson);
      return cachedSa;
    } catch (e) {
      console.warn('[FCM] Invalid FIREBASE_SERVICE_ACCOUNT_JSON:', e.message);
    }
  }
  const filePath = String(process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '').trim();
  if (filePath && fs.existsSync(filePath)) {
    try {
      cachedSa = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return cachedSa;
    } catch (e) {
      console.warn('[FCM] Failed reading FIREBASE_SERVICE_ACCOUNT_PATH:', e.message);
    }
  }
  return null;
}

function httpsPost(urlStr, headers, bodyStr) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlStr);
    const req = https.request(
      url,
      {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Length': Buffer.byteLength(bodyStr),
        },
        timeout: 10000,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = JSON.parse(data); } catch { parsed = { raw: data }; }
          resolve({ status: res.statusCode || 500, data: parsed });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('FCM request timeout')));
    req.write(bodyStr);
    req.end();
  });
}

async function getAccessToken(sa) {
  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && now < cachedTokenExp - 120) {
    return cachedToken;
  }
  const assertion = jwt.sign(
    {
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: sa.token_uri || 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    },
    sa.private_key,
    { algorithm: 'RS256' }
  );

  const form = `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${encodeURIComponent(assertion)}`;
  const res = await httpsPost(
    sa.token_uri || 'https://oauth2.googleapis.com/token',
    { 'Content-Type': 'application/x-www-form-urlencoded' },
    form
  );
  if (res.status < 200 || res.status >= 300 || !res.data?.access_token) {
    throw new Error(`OAuth token error (${res.status}): ${JSON.stringify(res.data)}`);
  }
  cachedToken = res.data.access_token;
  cachedTokenExp = now + Number(res.data.expires_in || 3600);
  return cachedToken;
}

async function sendHighPriorityDataPush(fcmToken, dataPayload = {}) {
  const sa = loadServiceAccount();
  if (!sa || !sa.project_id || !sa.client_email || !sa.private_key) {
    return { sent: false, reason: 'FCM service account not configured on server' };
  }
  if (!fcmToken) {
    return { sent: false, reason: 'No FCM token registered for this device' };
  }

  const accessToken = await getAccessToken(sa);
  const strData = {};
  for (const [k, v] of Object.entries(dataPayload)) {
    strData[k] = String(v ?? '');
  }

  const body = JSON.stringify({
    message: {
      token: fcmToken,
      data: strData,
      android: {
        priority: 'HIGH',
        ttl: '60s',
      },
    },
  });

  const res = await httpsPost(
    `https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`,
    {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body
  );

  const ok = res.status >= 200 && res.status < 300;
  return { sent: ok, status: res.status, data: res.data };
}

module.exports = {
  sendHighPriorityDataPush,
};
