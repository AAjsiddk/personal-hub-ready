'use strict';

/**
 * Finding the address the phone should use.
 * The app listens on 0.0.0.0, so any device on the same Wi-Fi can reach it by the
 * machine's own network address - not localhost, which on a phone means the phone.
 */

const os = require('os');

function isPrivate(ip) {
  return /^192\.168\./.test(ip) || /^10\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  Object.keys(ifaces).forEach(function (name) {
    (ifaces[name] || []).forEach(function (net) {
      const family = net.family;
      if (family !== 'IPv4' && family !== 4) return;
      if (net.internal) return;
      out.push({ iface: name, address: net.address });
    });
  });
  out.sort(function (a, b) {
    const pa = isPrivate(a.address) ? 0 : 1;
    const pb = isPrivate(b.address) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const wa = /^(wl|wlan|wifi|en0|wlp)/i.test(a.iface) ? 0 : 1;
    const wb = /^(wl|wlan|wifi|en0|wlp)/i.test(b.iface) ? 0 : 1;
    return wa - wb;
  });
  return out;
}

function lanUrls(port) {
  const p = Number(port) || 3000;
  return lanAddresses().map(function (x) {
    return { iface: x.iface, address: x.address, url: 'http://' + x.address + ':' + p };
  });
}

function primaryLanUrl(port) {
  const list = lanUrls(port);
  return list.length ? list[0].url : null;
}

/** Local mode: no hosted database and not running on Vercel. */
function isLocalMode() {
  return !process.env.DATABASE_URL && !process.env.VERCEL;
}

module.exports = { lanAddresses: lanAddresses, lanUrls: lanUrls, primaryLanUrl: primaryLanUrl, isLocalMode: isLocalMode };
