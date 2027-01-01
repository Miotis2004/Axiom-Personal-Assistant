/**
 * test-url-policy — pure unit tests for the Browser tab destination policy.
 * Run: node test-url-policy.js
 */

'use strict';

const { classifyUrl, isPrivateIPv4, isPrivateIPv6 } = require('./electron/services/url-policy');

let pass = 0, fail = 0;
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok  ' + name); }
  else { fail++; console.log('  FAIL ' + name + (extra ? ' — ' + extra : '')); }
}

console.log('url-policy tests');

// --- allowed ---
check('https public page allowed', classifyUrl('https://arxiv.org/abs/2401.12345').ok === true);
check('https with path/query allowed', classifyUrl('https://example.com/a/b?c=d#e').ok === true);
check('https non-standard port allowed', classifyUrl('https://example.com:8443/x').ok === true);
check('trailing root dot ok', classifyUrl('https://example.com./x').ok === true);
check('case-insensitive host', classifyUrl('HTTPS://ARXIV.ORG/abs/1').ok === true);

// --- scheme block ---
for (const bad of ['http://example.com', 'file:///c:/windows/win.ini', 'javascript:alert(1)', 'data:text/html,x']) {
  const r = classifyUrl(bad);
  check(`scheme refused: ${bad.slice(0, 20)}`, r.ok === false);
}
check('empty refused', classifyUrl('').ok === false);
check('garbage refused', classifyUrl('not a url !!').ok === false);

// --- local hostnames ---
for (const bad of ['https://localhost/x', 'https://LOCALHOST:1234/', 'https://foo.localhost/', 'https://printer.local/', 'https://db.internal/', 'https://router.lan/', 'https://box.home.arpa/']) {
  const r = classifyUrl(bad);
  check(`local hostname refused: ${bad}`, r.ok === false && r.reason === 'local-hostname');
}

// --- private IP literals ---
for (const bad of [
  'https://127.0.0.1/', 'https://127.9.9.9:9999/', 'https://10.0.0.5/', 'https://192.168.1.1/',
  'https://172.16.0.1/', 'https://172.31.255.254/', 'https://169.254.1.1/', 'https://100.64.0.1/',
  'https://0.0.0.0/', 'https://224.0.0.1/', 'https://255.255.255.255/',
  'https://[::1]/', 'https://[::]/', 'https://[fe80::1]/', 'https://[fd00::1]/', 'https://[fc00::9]/',
  'https://[::ffff:127.0.0.1]/'
]) {
  const r = classifyUrl(bad);
  check(`private IP refused: ${bad}`, r.ok === false && r.reason === 'private-address');
}
// public IPs allowed
check('public IPv4 allowed', classifyUrl('https://93.184.216.34/').ok === true);
check('public IPv6 allowed', classifyUrl('https://[2001:4860:4860::8888]/').ok === true);
// 172.32 is NOT private (outside 172.16/12)
check('172.32.x allowed', classifyUrl('https://172.32.0.1/').ok === true);

// --- blocked ports (inference ports) ---
check('static blocked port refused', classifyUrl('https://example.com:47831/v1/chat').ok === false);
check('extra blocked port refused', classifyUrl('https://example.com:9999/', { blockedPorts: [9999] }).ok === false);
check('extra blocked port does not over-block', classifyUrl('https://example.com:8443/', { blockedPorts: [9999] }).ok === true);
check('port on localhost still local-hostname', classifyUrl('https://localhost:47831/').ok === false);

// --- helper sanity ---
check('isPrivateIPv4 basics', isPrivateIPv4('10.1.2.3') && !isPrivateIPv4('8.8.8.8'));
check('isPrivateIPv6 basics', isPrivateIPv6('::1') && isPrivateIPv6('fe80::a') && !isPrivateIPv6('2001:4860::1'));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);