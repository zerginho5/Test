function validate(payload) {
  if (!payload || typeof payload.message !== 'string' || !payload.message.trim()) {
    return 'Field "payload.message" must be a non-empty string';
  }
  return null;
}

async function send(eventType, payload) {
  const target = payload.slack_channel || '#general';
  const detail = `Slack message simulated to ${target} [${eventType}]: ${payload.message.trim()}`;
  console.log(`[slack] ${detail}`);

  return {
    channel: 'slack',
    status: 'sent',
    detail,
    sentAt: new Date().toISOString(),
  };
}

module.exports = {
  name: 'slack',
  validate,
  send,
};
