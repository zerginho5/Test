const fs = require('fs');
const path = require('path');
const express = require('express');
const { getChannel, listChannels } = require('./channels');

function loadLocalEnv() {
  if (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID) {
    return;
  }
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) {
    return;
  }
  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      continue;
    }
    const separatorIndex = trimmed.indexOf('=');
    if (separatorIndex === -1) {
      continue;
    }
    const key = trimmed.slice(0, separatorIndex).trim();
    let value = trimmed.slice(separatorIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadLocalEnv();

const PORT = process.env.PORT || 3000;

const EVENT_ROUTING = {
  USER_WELCOME: ['email', 'slack'],
  ORDER_CREATED: ['email'],
  SECURITY_ALERT: ['slack', 'email'],
};

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveTargetChannels(eventType, explicitChannels) {
  if (explicitChannels !== undefined) {
    const isValidArray =
      Array.isArray(explicitChannels) &&
      explicitChannels.length > 0 &&
      explicitChannels.every((item) => typeof item === 'string' && item.trim().length > 0);

    if (!isValidArray) {
      return { error: 'Field "channels" must be a non-empty array of channel names' };
    }

    const uniqueChannels = Array.from(
      new Set(explicitChannels.map((item) => item.trim().toLowerCase())),
    );
    return { channels: uniqueChannels };
  }

  const defaultChannels = EVENT_ROUTING[eventType];
  if (!defaultChannels || defaultChannels.length === 0) {
    return {
      error: `No "channels" provided and no default routing rule found for event_type "${eventType}"`,
    };
  }

  return { channels: defaultChannels };
}

async function dispatchToChannel(channelName, eventType, payload) {
  const channel = getChannel(channelName);
  if (!channel) {
    throw new Error(`Channel "${channelName}" is not registered`);
  }

  const validationError = channel.validate(payload);
  if (validationError) {
    throw new Error(validationError);
  }

  return channel.send(eventType, payload);
}

const app = express();
app.use(express.json());

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/v1/notifications/channels', (_req, res) => {
  res.status(200).json({ channels: listChannels() });
});

app.post('/v1/notifications/dispatch', async (req, res, next) => {
  try {
    const { event_type: rawEventType, channels: explicitChannels, payload } = req.body || {};

    if (typeof rawEventType !== 'string' || !rawEventType.trim()) {
      return res.status(400).json({ error: 'Field "event_type" must be a non-empty string' });
    }

    if (!isPlainObject(payload)) {
      return res.status(400).json({ error: 'Field "payload" must be a JSON object' });
    }

    const eventType = rawEventType.trim().toUpperCase();
    const resolution = resolveTargetChannels(eventType, explicitChannels);

    if (resolution.error) {
      return res.status(400).json({ error: resolution.error });
    }

    const targetChannels = resolution.channels;
    const settledResults = await Promise.allSettled(
      targetChannels.map((channelName) => dispatchToChannel(channelName, eventType, payload)),
    );

    const results = settledResults.map((outcome, index) => {
      if (outcome.status === 'fulfilled') {
        return outcome.value;
      }
      return {
        channel: targetChannels[index],
        status: 'failed',
        error: outcome.reason ? outcome.reason.message : 'Unknown error',
      };
    });

    const sentCount = results.filter((item) => item.status === 'sent').length;
    const failedCount = results.length - sentCount;

    let statusCode = 200;
    let overallStatus = 'sent';

    if (sentCount === 0) {
      statusCode = 422;
      overallStatus = 'failed';
    } else if (failedCount > 0) {
      statusCode = 207;
      overallStatus = 'partial';
    }

    return res.status(statusCode).json({
      event_type: eventType,
      status: overallStatus,
      summary: {
        total: results.length,
        sent: sentCount,
        failed: failedCount,
      },
      results,
    });
  } catch (error) {
    return next(error);
  }
});

app.use((_req, res) => {
  res.status(404).json({ error: 'Route not found' });
});

app.use((err, _req, res, _next) => {
  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Malformed JSON body' });
  }
  return res.status(500).json({ error: 'Internal server error' });
});

if (require.main === module) {
  const emailMode = process.env.SENDGRID_API_KEY && process.env.SENDGRID_FROM_EMAIL ? 'sendgrid' : 'simulated';
  app.listen(PORT, () => {
    console.log(
      `Notification Hub listening on port ${PORT} (channels: ${listChannels().join(', ')}; email: ${emailMode})`,
    );
  });
}

module.exports = app;
