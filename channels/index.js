const fs = require('fs');
const path = require('path');

function loadChannels() {
  const registry = {};
  const files = fs
    .readdirSync(__dirname)
    .filter((file) => file.endsWith('.js') && file !== 'index.js')
    .sort();

  for (const file of files) {
    const channelModule = require(path.join(__dirname, file));
    const isValidChannel =
      channelModule &&
      typeof channelModule.name === 'string' &&
      channelModule.name.trim().length > 0 &&
      typeof channelModule.validate === 'function' &&
      typeof channelModule.send === 'function';

    if (isValidChannel) {
      registry[channelModule.name.trim().toLowerCase()] = channelModule;
    }
  }

  return registry;
}

const channelsRegistry = loadChannels();

function getChannel(name) {
  if (typeof name !== 'string') {
    return null;
  }
  return channelsRegistry[name.trim().toLowerCase()] || null;
}

function listChannels() {
  return Object.keys(channelsRegistry);
}

module.exports = {
  getChannel,
  listChannels,
};
