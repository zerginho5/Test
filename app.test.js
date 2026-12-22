const fs = require('fs');
const path = require('path');
const app = require('./app');
const emailChannel = require('./channels/email');
const slackChannel = require('./channels/slack');

function startServer(expressApp) {
  return new Promise((resolve) => {
    const server = expressApp.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

describe('Channel unit tests', () => {
  test('emailChannel validates payload and simulates sending', async () => {
    expect(emailChannel.validate({ message: 'Hola' })).toMatch(/email/i);
    expect(emailChannel.validate({ email: 'dev@example.com', message: '' })).toMatch(/message/i);
    expect(emailChannel.validate({ email: 'dev@example.com', message: 'Hola' })).toBeNull();

    const result = await emailChannel.send('USER_WELCOME', {
      email: 'dev@example.com',
      message: 'Hola',
    });
    expect(result.channel).toBe('email');
    expect(result.status).toBe('sent');
    expect(result.sentAt).toBeTruthy();
  });

  test('slackChannel validates payload and simulates sending', async () => {
    expect(slackChannel.validate({})).toMatch(/message/i);
    expect(slackChannel.validate({ message: 'Alerta' })).toBeNull();

    const result = await slackChannel.send('SECURITY_ALERT', { message: 'Alerta' });
    expect(result.channel).toBe('slack');
    expect(result.status).toBe('sent');
  });

  test('emailChannel sends via SendGrid API when credentials are set', async () => {
    const originalFetch = global.fetch;
    const originalKey = process.env.SENDGRID_API_KEY;
    const originalFrom = process.env.SENDGRID_FROM_EMAIL;

    const mockFetch = jest.fn().mockResolvedValue({ ok: true, status: 202, text: async () => '' });
    global.fetch = mockFetch;
    process.env.SENDGRID_API_KEY = 'SG.test-key';
    process.env.SENDGRID_FROM_EMAIL = 'no-reply@example.com';

    try {
      const result = await emailChannel.send('USER_WELCOME', {
        email: 'dev@example.com',
        subject: 'Bienvenido',
        message: 'Hola desde SendGrid',
      });

      expect(result.channel).toBe('email');
      expect(result.status).toBe('sent');
      expect(result.detail).toMatch(/SendGrid/);
      expect(mockFetch).toHaveBeenCalledTimes(1);

      const [url, options] = mockFetch.mock.calls[0];
      expect(url).toBe('https://api.sendgrid.com/v3/mail/send');
      expect(options.headers.Authorization).toBe('Bearer SG.test-key');
      const sentBody = JSON.parse(options.body);
      expect(sentBody.personalizations[0].to[0].email).toBe('dev@example.com');
      expect(sentBody.from.email).toBe('no-reply@example.com');
      expect(sentBody.subject).toBe('Bienvenido');
    } finally {
      global.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.SENDGRID_API_KEY;
      else process.env.SENDGRID_API_KEY = originalKey;
      if (originalFrom === undefined) delete process.env.SENDGRID_FROM_EMAIL;
      else process.env.SENDGRID_FROM_EMAIL = originalFrom;
    }
  });

  test('emailChannel throws error when SendGrid returns non-2xx status', async () => {
    const originalFetch = global.fetch;
    const originalKey = process.env.SENDGRID_API_KEY;
    const originalFrom = process.env.SENDGRID_FROM_EMAIL;

    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => 'Unauthorized',
    });
    process.env.SENDGRID_API_KEY = 'SG.invalid';
    process.env.SENDGRID_FROM_EMAIL = 'no-reply@example.com';

    try {
      await expect(
        emailChannel.send('USER_WELCOME', {
          email: 'dev@example.com',
          message: 'Hola',
        }),
      ).rejects.toThrow(/SendGrid responded with HTTP 401/);
    } finally {
      global.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.SENDGRID_API_KEY;
      else process.env.SENDGRID_API_KEY = originalKey;
      if (originalFrom === undefined) delete process.env.SENDGRID_FROM_EMAIL;
      else process.env.SENDGRID_FROM_EMAIL = originalFrom;
    }
  });
});

describe('Notification Hub HTTP API', () => {
  let srv;

  beforeAll(async () => {
    srv = await startServer(app);
  });

  afterAll(async () => {
    await srv.close();
  });

  test('GET /health returns status ok', async () => {
    const res = await fetch(`${srv.baseUrl}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });

  test('GET /v1/notifications/channels lists dynamically loaded channels', async () => {
    const res = await fetch(`${srv.baseUrl}/v1/notifications/channels`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.channels).toEqual(expect.arrayContaining(['email', 'slack']));
  });

  test('POST /v1/notifications/dispatch returns 200 when all channels succeed', async () => {
    const res = await fetch(`${srv.baseUrl}/v1/notifications/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event_type: 'USER_WELCOME',
        channels: ['slack', 'email'],
        payload: {
          user_id: '12345',
          email: 'dev@example.com',
          message: 'Bienvenido a la plataforma',
        },
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('sent');
    expect(body.summary).toEqual({ total: 2, sent: 2, failed: 0 });
  });

  test('POST /v1/notifications/dispatch returns 207 on partial failure', async () => {
    const res = await fetch(`${srv.baseUrl}/v1/notifications/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event_type: 'USER_WELCOME',
        channels: ['slack', 'email'],
        payload: {
          user_id: '12345',
          message: 'Falta el correo',
        },
      }),
    });

    expect(res.status).toBe(207);
    const body = await res.json();
    expect(body.status).toBe('partial');
    expect(body.summary).toEqual({ total: 2, sent: 1, failed: 1 });
  });

  test('POST /v1/notifications/dispatch returns 422 when all channels fail', async () => {
    const res = await fetch(`${srv.baseUrl}/v1/notifications/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event_type: 'USER_WELCOME',
        channels: ['nonexistent'],
        payload: { message: 'Hola' },
      }),
    });

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.status).toBe('failed');
  });

  test('POST /v1/notifications/dispatch resolves default channels by event_type', async () => {
    const res = await fetch(`${srv.baseUrl}/v1/notifications/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        event_type: 'ORDER_CREATED',
        payload: {
          email: 'buyer@example.com',
          message: 'Pedido confirmado',
        },
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.results).toHaveLength(1);
    expect(body.results[0].channel).toBe('email');
  });

  test('POST /v1/notifications/dispatch returns 400 on invalid payload or malformed JSON', async () => {
    const missingEvent = await fetch(`${srv.baseUrl}/v1/notifications/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ payload: { message: 'Hola' } }),
    });
    expect(missingEvent.status).toBe(400);

    const badJson = await fetch(`${srv.baseUrl}/v1/notifications/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid json',
    });
    expect(badJson.status).toBe(400);
  });

  test('returns 404 for unknown routes', async () => {
    const res = await fetch(`${srv.baseUrl}/unknown`);
    expect(res.status).toBe(404);
  });
});

describe('Extensibility via dynamic channel discovery', () => {
  test('auto-loads a new telegram channel without modifying app.js or channels/index.js', async () => {
    const telegramPath = path.join(__dirname, 'channels', 'telegram.js');
    const telegramCode = [
      'function validate(payload) {',
      "  if (!payload || !payload.chat_id) return 'Missing chat_id';",
      '  return null;',
      '}',
      'async function send(eventType, payload) {',
      "  return { channel: 'telegram', status: 'sent', detail: `Sent to ${payload.chat_id}`, sentAt: new Date().toISOString() };",
      '}',
      "module.exports = { name: 'telegram', validate, send };",
    ].join('\n');

    fs.writeFileSync(telegramPath, telegramCode, 'utf8');
    let tempServer;

    try {
      jest.resetModules();
      const reloadedApp = require('./app');
      tempServer = await startServer(reloadedApp);

      const channelsRes = await fetch(`${tempServer.baseUrl}/v1/notifications/channels`);
      const channelsBody = await channelsRes.json();
      expect(channelsBody.channels).toContain('telegram');

      const dispatchRes = await fetch(`${tempServer.baseUrl}/v1/notifications/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event_type: 'CUSTOM_ALERT',
          channels: ['telegram'],
          payload: { chat_id: 'tg-123', message: 'Hola desde Telegram' },
        }),
      });

      expect(dispatchRes.status).toBe(200);
      const dispatchBody = await dispatchRes.json();
      expect(dispatchBody.results[0].channel).toBe('telegram');
      expect(dispatchBody.results[0].status).toBe('sent');
    } finally {
      if (tempServer) {
        await tempServer.close();
      }
      if (fs.existsSync(telegramPath)) {
        fs.unlinkSync(telegramPath);
      }
    }
  });
});
