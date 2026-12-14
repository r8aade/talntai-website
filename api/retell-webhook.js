const crypto = require('crypto');

// Receives call results from the AI phone line (Retell) and emails them to us,
// because Retell doesn't email call results itself. Needs RETELL_API_KEY (the key
// with the "webhook" badge) and RESEND_API_KEY in Vercel.

function getRawBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Header looks like v={ms timestamp},d={hex hmac of rawBody + timestamp}.
function isValidRetellSignature(rawBody, header, apiKey, toleranceMs = 5 * 60 * 1000) {
  const match = /^v=(\d+),d=([0-9a-f]+)$/i.exec(header || '');
  if (!match) return false;
  if (Math.abs(Date.now() - Number(match[1])) > toleranceMs) return false;
  const expected = crypto.createHmac('sha256', apiKey).update(rawBody + match[1], 'utf8').digest();
  const actual = Buffer.from(match[2], 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

const oneLine = (v) => String(v).replace(/\s+/g, ' ').trim().slice(0, 100);

function buildEmail(call) {
  const analysis = call.call_analysis || {};
  const fields = analysis.custom_analysis_data || {};
  const minutes = call.start_timestamp && call.end_timestamp
    ? ((call.end_timestamp - call.start_timestamp) / 60000).toFixed(1)
    : '?';
  const who = oneLine(fields.caller_name || call.from_number || 'unknown caller');
  const wantsCallback = fields.wants_callback === true || fields.wants_callback === 'true';

  return {
    subject: `${wantsCallback ? 'CALL BACK: ' : ''}AI line call from ${who}`,
    text: [
      `From: ${call.from_number || '(web test call)'}`,
      `Length: ${minutes} min`,
      ...Object.entries(fields).map(([k, v]) => `${k.replace(/_/g, ' ')}: ${v === '' || v == null ? '(not given)' : v}`),
      '',
      'Summary',
      analysis.call_summary || '(none)',
      '',
      'Transcript',
      call.transcript || '(none)',
    ].join('\n'),
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const { RETELL_API_KEY, RESEND_API_KEY } = process.env;
  if (!RETELL_API_KEY || !RESEND_API_KEY) {
    return res.status(500).json({ error: 'Server not configured' });
  }

  const rawBody = await getRawBody(req);
  if (!isValidRetellSignature(rawBody, req.headers['x-retell-signature'], RETELL_API_KEY)) {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  const { event, call } = JSON.parse(rawBody);
  // Other events arrive first without the summary; only the last one is worth an email.
  if (event !== 'call_analyzed' || !call) return res.status(200).json({ ok: true });

  const { subject, text } = buildEmail(call);
  const sent = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'Talnt AI Phone Line <notifications@talntai.com>',
      to: [process.env.LEAD_NOTIFICATION_EMAIL || 'setup@talntai.com'],
      subject,
      text,
    }),
  });
  if (!sent.ok) {
    console.error('Call email failed:', sent.status, await sent.text());
    return res.status(502).json({ error: 'Email failed' });
  }
  return res.status(200).json({ ok: true });
};
