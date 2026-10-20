/* eslint-disable @typescript-eslint/no-require-imports -- exercise real Node sockets and fetch. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const ts = require('typescript');
const { once } = require('node:events');
function fixture() {
  const exports = {}, logs = [];
  vm.runInNewContext(ts.transpileModule(fs.readFileSync('lib/ai-network-diagnostics.ts', 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText, { exports, require, process, console: { info: (_name, data) => logs.push(JSON.parse(data)) } });
  return { observe: (run, telemetryId = 'test') => exports.observeAiConnection({ endpointHost: 'localhost', telemetryId, model: 'fixture', operation: 'test' }, run), logs };
}
async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const sockets = new Set();
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  t.after(() => { for (const socket of sockets) socket.destroy(); server.close(); });
  return server.address().port;
}

test('actual fetch logs resolved and connected IPs, redacts requests, and identifies pooled sockets', async t => {
  let count = 0;
  const port = await listen(http.createServer((_req, res) => { count++; res.end('secret-response'); }), t);
  const f = fixture();
  for (let i = 0; i < 3; i++) {
    const response = await f.observe(() => fetch(`http://localhost:${port}/private-path`, { headers: { authorization: 'secret-key' } }));
    await response.text();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(count, 3, 'instrumentation must not add requests or retries');
  assert.ok(f.logs.some(log => log.events.some(e => e.event === 'dns_lookup' && e.address === '127.0.0.1')));
  assert.ok(f.logs.some(log => log.events.some(e => e.event === 'tcp_connected' && e.remoteAddress === '127.0.0.1')));
  assert.ok(f.logs.some(log => log.events.some(e => e.event === 'request_sent' && !e.newConnectionObserved)));
  for (const value of ['private-path', 'secret-key', 'secret-response', 'authorization']) assert.ok(!JSON.stringify(f.logs).includes(value));
});

test('TLS success reports verified protocol and socket address', async t => {
  const credentials = require('./helpers/network-tls-fixture.cjs');
  const server = tls.createServer(credentials, socket => socket.end('ok'));
  const port = await listen(server, t);
  const f = fixture();
  await f.observe(() => new Promise((resolve, reject) => {
    const socket = tls.connect({ host: 'localhost', port, ca: credentials.cert }, () => resolve());
    socket.on('error', reject);
    socket.resume();
  }));
  const events = f.logs[0].events;
  assert.ok(events.some(e => e.event === 'tcp_connected'));
  assert.ok(events.some(e => e.event === 'tls_connected' && e.authorized && e.protocol.startsWith('TLSv1.')));
});

test('a stalled TLS handshake is distinguished from TCP failure without changing the deadline', async t => {
  const port = await listen(net.createServer(socket => socket.resume()), t);
  const f = fixture();
  await assert.rejects(f.observe(() => fetch(`https://localhost:${port}`, { signal: AbortSignal.timeout(150) })));
  const log = f.logs[0];
  assert.equal(log.outcome, 'transport_error');
  assert.equal(log.stage, 'tls');
  assert.ok(log.events.some(e => e.event === 'tcp_connected' && e.remotePort === port));
  assert.ok(!log.events.some(e => e.event === 'tls_connected'));
});

test('concurrent requests keep actual sockets associated with the right telemetry ID', async t => {
  const first = await listen(http.createServer((_req, res) => setTimeout(() => res.end('one'), 25)), t);
  const second = await listen(http.createServer((_req, res) => res.end('two')), t);
  const f = fixture();
  await Promise.all([['one', first], ['two', second]].map(async ([id, port]) => {
    const response = await f.observe(() => fetch(`http://localhost:${port}`), id);
    await response.text();
  }));
  for (const [id, port] of [['one', first], ['two', second]]) {
    const log = f.logs.find(entry => entry.telemetryId === id);
    assert.ok(log.events.some(e => e.event === 'request_sent' && e.remotePort === port));
    assert.ok(log.events.every(e => e.remotePort === undefined || e.remotePort === port));
  }
});

test('DNS failure with no address preserves the error and never logs its raw message', async () => {
  const f = fixture();
  await assert.rejects(f.observe(() => new Promise((resolve, reject) => {
    const socket = net.connect({ host: 'localhost', port: 443,
      lookup: (_host, _options, callback) => queueMicrotask(() => callback(Object.assign(new Error('secret-dns-message'), { code: 'ENOTFOUND' }))),
    });
    socket.on('connect', resolve);
    socket.on('error', reject);
  })), { code: 'ENOTFOUND' });
  assert.equal(f.logs[0].stage, 'dns');
  assert.ok(f.logs[0].events.some(e => e.event === 'dns_lookup' && e.code === 'ENOTFOUND' && e.address === undefined));
  assert.ok(!JSON.stringify(f.logs).includes('secret-dns-message'));
});
