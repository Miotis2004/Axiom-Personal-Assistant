/**
 * url-policy — destination policy for the sandboxed Browser tab.
 *
 * Pure module (no Electron imports) so it can be unit-tested. The browser
 * guest view must only ever reach PUBLIC HTTPS destinations:
 *   - only the https: scheme is allowed (http:, file:, etc. are refused);
 *   - loopback / private / link-local / unspecified / multicast IP literals
 *     are refused (both IPv4 and IPv6, including ::ffff: mapped addresses);
 *   - hostname forms that always point at local machines are refused
 *     (localhost, *.localhost, *.local, *.internal, *.lan, *.home.arpa);
 *   - explicit ports on a blocklist (AXIOM's own inference ports and any
 *     operator-supplied extras) are refused, whatever the host.
 *
 * DNS names that merely RESOLVE to private addresses are handled separately
 * by an async resolver check in main.js (this module is synchronous).
 */

'use strict';

const { isIP } = require('net');

// Ports AXIOM itself serves on. The configured inference port is passed in
// at runtime (see inferencePorts() in main.js); these are static additions.
const STATIC_BLOCKED_PORTS = [47831];

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];
const BLOCKED_HOST_EXACT = ['localhost'];

/** True for IPv4 literals in ranges that must never be browsable. */
function isPrivateIPv4(ip) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 0 || a === 10 || a === 127) return true;      // this-network, private, loopback
  if (a === 100 && b >= 64 && b <= 127) return true;      // CGNAT
  if (a === 169 && b === 254) return true;                // link-local
  if (a === 172 && b >= 16 && b <= 31) return true;       // private
  if (a === 192 && b === 168) return true;                // private
  if (a === 198 && (b === 18 || b === 19)) return true;   // benchmarking
  if (a >= 224) return true;                              // multicast + reserved
  return false;
}

/** True for IPv6 literals that are loopback / unique-local / link-local / unspecified / multicast. */
function isPrivateIPv6(ip) {
  let s = String(ip).toLowerCase().trim();
  // Strip a bracketed form if one slipped through.
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  // IPv4-mapped / -compatible: evaluate the embedded IPv4. WHATWG URL may
  // render the mapped form in hex (::ffff:7f00:1), so accept both.
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (mapped) return isPrivateIPv4(mapped[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    return isPrivateIPv4(`${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`);
  }
  if (s === '::' || s === '::1') return true;              // unspecified / loopback
  if (/^fe[89ab]/.test(s)) return true;                    // fe80::/10 link-local
  if (/^(fc|fd)/.test(s)) return true;                     // fc00::/7 unique-local
  if (/^[23]/.test(s)) return false;                       // 2000::/3 global unicast
  if (/^ff/.test(s)) return true;                          // ff00::/8 multicast
  // Exotic/other forms: not flagged here; the async resolver check in
  // main.js is the backstop for anything this synchronous pass misses.
  return false;
}

function isPrivateIpLiteral(host) {
  // WHATWG URL keeps IPv6 literals bracketed in .hostname; normalize first.
  let h = String(host || '');
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (isIP(h) === 4) return isPrivateIPv4(h);
  if (isIP(h) === 6) return isPrivateIPv6(h);
  return false;
}

/**
 * Classify a URL for the browser guest view.
 *
 * @param {string} rawUrl
 * @param {object} [opts]
 * @param {number[]} [opts.blockedPorts] extra ports to refuse (e.g. the
 *        configured inference port).
 * @returns {{ok: true, url: string} | {ok: false, reason: string}}
 */
function classifyUrl(rawUrl, opts = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { ok: false, reason: 'empty-url' };
  }
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch (_) {
    return { ok: false, reason: 'invalid-url' };
  }
  if (u.protocol !== 'https:') {
    return { ok: false, reason: `scheme-not-allowed:${u.protocol}` };
  }
  let host = u.hostname.toLowerCase();
  // Strip a trailing root dot ("example.com." is the same host).
  if (host.endsWith('.')) host = host.slice(0, -1);
  if (!host) return { ok: false, reason: 'empty-host' };

  if (BLOCKED_HOST_EXACT.includes(host) || BLOCKED_HOST_SUFFIXES.some((s) => host.endsWith(s))) {
    return { ok: false, reason: 'local-hostname' };
  }
  if (isPrivateIpLiteral(host)) {
    return { ok: false, reason: 'private-address' };
  }
  if (u.port) {
    const port = Number(u.port);
    const blocked = [...STATIC_BLOCKED_PORTS, ...(opts.blockedPorts || [])];
    if (blocked.includes(port)) {
      return { ok: false, reason: 'blocked-port' };
    }
  }
  return { ok: true, url: u.toString() };
}

module.exports = {
  classifyUrl,
  isPrivateIPv4,
  isPrivateIPv6,
  isPrivateIpLiteral,
  STATIC_BLOCKED_PORTS,
  BLOCKED_HOST_SUFFIXES
};