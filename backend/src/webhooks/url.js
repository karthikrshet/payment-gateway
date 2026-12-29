const dns = require('dns/promises');
const { BlockList, isIP } = require('net');
const { httpError } = require('../lib/errors');
const { allowPrivateWebhooks } = require('../config');

const blocked = new BlockList();
for (const [net, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
]) blocked.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8], ['64:ff9b::', 96]]) {
  blocked.addSubnet(net, bits, 'ipv6');
}

function isPrivate(address) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)?.[1];
  const ip = mapped || address;
  // BlockList also understands the hexadecimal form of mapped addresses.
  return blocked.check(ip, isIP(ip) === 6 ? 'ipv6' : 'ipv4');
}

/** A merchant chooses this URL, so it must not lead into our own network. */
async function checkWebhookUrl(value, { allowPrivate = allowPrivateWebhooks } = {}) {
  let url;
  try { url = new URL(value); } catch { throw httpError(400, 'Invalid URL'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw httpError(400, 'url must start with http:// or https://');
  if (url.username || url.password) throw httpError(400, 'url must not contain a password');
  if (allowPrivate) return url;

  if (url.protocol !== 'https:') throw httpError(400, 'url must start with https://');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses;
  try {
    addresses = isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
  } catch {
    throw httpError(400, 'The host of this url cannot be found');
  }
  if (!addresses.length || addresses.some(isPrivate)) throw httpError(400, 'url must be publicly reachable');
  return url;
}

module.exports = { checkWebhookUrl, isPrivate };
