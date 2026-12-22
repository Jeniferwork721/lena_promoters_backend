const { postAskEva, buildAskEvaTemplatePayload } = require('../services/askevaAuto.service');

/**
 * POST /api/v1/whatsapp/askeva-send
 * Sends a template WhatsApp message via AskEva API (currently enabled for Jenifer).
 */
async function sendAskEvaTemplate(req, res, next) {
  try {
    const roleUpper = String(req.staff?.role || '').toUpperCase();
    const perms = Array.isArray(req.staff?.permissions)
      ? req.staff.permissions
      : (typeof req.staff?.permissions === 'string' ? JSON.parse(req.staff.permissions || '[]') : []);
    const isAllowed = ['ADMIN', 'SUPER_ADMIN', 'MD'].includes(roleUpper) ||
      perms.includes('*') ||
      perms.includes('askeva_auto_send');
    if (!isAllowed) {
      return res.status(403).json({
        success: false,
        message: 'Access denied: AskEva WhatsApp permission is required.',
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
    const videoUrl = String(req.body?.videoUrl || '').trim();
    const rawParams = Array.isArray(req.body?.parameters)
      ? req.body.parameters
      : [req.body?.param1 ?? '6-7', req.body?.param2 ?? ''];

    const payload = buildAskEvaTemplatePayload({
      to: cleanTo,
      templateName,
      languageCode,
      videoUrl,
      bodyParameters: rawParams,
    });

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
