const https = require('https');

function postAskEva(token, payload) {
  return new Promise((resolve, reject) => {
    const bodyStr = JSON.stringify(payload);
    const url = new URL(`https://backend.askeva.io/v1/message/send-message?token=${encodeURIComponent(token)}`);
    const req = https.request(
      url,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyStr),
        },
        timeout: 15000,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          let parsed = null;
          try {
            parsed = JSON.parse(data);
          } catch (_) {
            parsed = { raw: data };
          }
          resolve({ status: res.statusCode || 500, data: parsed });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('AskEva API request timed out'));
    });
    req.write(bodyStr);
    req.end();
  });
}

/**
 * POST /api/v1/whatsapp/askeva-send
 * Sends a template WhatsApp message via AskEva API (currently enabled for Jenifer).
 */
async function sendAskEvaTemplate(req, res, next) {
  try {
    const staffName = String(req.staff?.fullName || req.staff?.name || '').toLowerCase();
    if (!staffName.includes('jenifer')) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: AskEva WhatsApp option is currently enabled for Jenifer only.',
      });
    }

    const token = String(req.body?.token || process.env.ASKEVA_TOKEN || '').trim();
    if (!token) {
      return res.status(400).json({
        success: false,
        message: 'AskEva token is required. Configure ASKEVA_TOKEN on the server or provide it in the prompt.',
      });
    }

    let cleanTo = String(req.body?.to || '').replace(/\D/g, '');
    if (cleanTo.length === 10) {
      cleanTo = `91${cleanTo}`;
    }
    if (cleanTo.length < 11) {
      return res.status(400).json({
        success: false,
        message: 'Valid WhatsApp number with country code is required (e.g. 919876543210).',
      });
    }

    const templateName = String(req.body?.templateName || 'testapitemp').trim() || 'testapitemp';
    const languageCode = String(req.body?.languageCode || 'en').trim() || 'en';
    const rawParams = Array.isArray(req.body?.parameters)
      ? req.body.parameters
      : [req.body?.param1 ?? '6-7', req.body?.param2 ?? 'something'];

    const parameters = rawParams
      .map((p) => String(p ?? '').trim())
      .filter((p) => p.length > 0)
      .map((p) => ({ type: 'text', text: p }));

    const payload = {
      to: cleanTo,
      type: 'template',
      template: {
        language: {
          policy: 'deterministic',
          code: languageCode,
        },
        name: templateName,
        components: parameters.length > 0
          ? [
              {
                type: 'body',
                parameters,
              },
            ]
          : [],
      },
    };

    const result = await postAskEva(token, payload);
    const ok = result.status >= 200 && result.status < 300;
    if (!ok) {
      return res.status(result.status).json({
        success: false,
        message: result.data?.message || result.data?.error || `AskEva API returned HTTP ${result.status}`,
        askEvaResponse: result.data,
      });
    }

    return res.status(200).json({
      success: true,
      message: `WhatsApp template "${templateName}" sent to ${cleanTo}.`,
      data: result.data,
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  sendAskEvaTemplate,
};
