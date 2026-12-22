const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SENDGRID_ENDPOINT = 'https://api.sendgrid.com/v3/mail/send';

function validate(payload) {
  if (!payload || typeof payload.email !== 'string' || !EMAIL_PATTERN.test(payload.email.trim())) {
    return 'Field "payload.email" must be a valid email address';
  }
  if (typeof payload.message !== 'string' || !payload.message.trim()) {
    return 'Field "payload.message" must be a non-empty string';
  }
  return null;
}

async function sendWithSendGrid({ apiKey, fromEmail, toEmail, subject, message }) {
  const response = await fetch(SENDGRID_ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: toEmail }] }],
      from: { email: fromEmail },
      subject,
      content: [{ type: 'text/plain', value: message }],
    }),
    signal: AbortSignal.timeout(5000),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`SendGrid responded with HTTP ${response.status}: ${errorText || 'unknown error'}`);
  }
}

async function send(eventType, payload) {
  const recipient = payload.email.trim();
  const message = payload.message.trim();
  const subject =
    typeof payload.subject === 'string' && payload.subject.trim()
      ? payload.subject.trim()
      : `[${eventType}] Notification`;

  const apiKey = process.env.SENDGRID_API_KEY;
  const fromEmail = process.env.SENDGRID_FROM_EMAIL;

  if ((apiKey && !fromEmail) || (!apiKey && fromEmail)) {
    throw new Error('Incomplete SendGrid configuration: both SENDGRID_API_KEY and SENDGRID_FROM_EMAIL are required');
  }

  if (apiKey && fromEmail) {
    await sendWithSendGrid({
      apiKey,
      fromEmail,
      toEmail: recipient,
      subject,
      message,
    });

    const detail = `Email sent via SendGrid to ${recipient} [${eventType}]`;
    console.log(`[email] ${detail}`);

    return {
      channel: 'email',
      status: 'sent',
      detail,
      sentAt: new Date().toISOString(),
    };
  }

  const detail = `Email simulated for ${recipient} [${eventType}]: ${message}`;
  console.log(`[email] ${detail}`);

  return {
    channel: 'email',
    status: 'sent',
    detail,
    sentAt: new Date().toISOString(),
  };
}

module.exports = {
  name: 'email',
  validate,
  send,
};
