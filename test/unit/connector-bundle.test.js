/* connector-bundle.test.js — the Claude Desktop extension file (connector/dist/core-facility-connector.mcpb).
 *
 * A facility manager downloads that file straight from the repository, so it has to be (1) a valid
 * extension bundle by the published format, (2) the same CONTENT as the sources it was built from
 * (compared byte for byte, never by date), and (3) the same version as the app. The archive is read
 * here by a reader of its own, not by the one in connector/build-bundle.js, so a fault in the
 * writer cannot hide behind a matching fault in the reader. Needs nothing installed.
 */
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawnSync, spawn } = require('node:child_process');
const readline = require('node:readline');
const { REPO } = require('./helpers/load-module');

const BUNDLE = path.join(REPO, 'connector', 'dist', 'core-facility-connector.mcpb');
const file = (rel) => fs.readFileSync(path.join(REPO, rel));

// A deliberately plain zip reader: central directory, stored or deflate, CRC checked.
function unzip(buf) {
  const out = {};
  let end = -1;
  for (let i = buf.length - 22; i >= 0 && end < 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) end = i;
  assert.ok(end >= 0, 'no end-of-archive record: not a zip file');
  const total = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  for (let n = 0; n < total; n++) {
    assert.equal(buf.readUInt32LE(at), 0x02014b50, 'central directory entry ' + n);
    const method = buf.readUInt16LE(at + 10), crc = buf.readUInt32LE(at + 16), csize = buf.readUInt32LE(at + 20), usize = buf.readUInt32LE(at + 24);
    const nl = buf.readUInt16LE(at + 28), xl = buf.readUInt16LE(at + 30), cl = buf.readUInt16LE(at + 32), lo = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nl);
    assert.equal(buf.readUInt32LE(lo), 0x04034b50, 'local header of ' + name);
    const start = lo + 30 + buf.readUInt16LE(lo + 26) + buf.readUInt16LE(lo + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 0 ? raw : method === 8 ? zlib.inflateRawSync(raw) : assert.fail('compression method ' + method);
    assert.equal(data.length, usize, name + ' size');
    assert.equal(zlib.crc32 ? zlib.crc32(data) : crc, crc, name + ' checksum');
    out[name] = Buffer.from(data);
    at += 46 + nl + xl + cl;
  }
  return out;
}

const bundle = fs.existsSync(BUNDLE) ? unzip(fs.readFileSync(BUNDLE)) : null;
const manifest = bundle && JSON.parse(bundle['manifest.json'].toString('utf8'));

describe('the extension file', () => {
  test('exists, and is a readable zip with manifest.json at its top level', () => {
    assert.ok(bundle, 'connector/dist/core-facility-connector.mcpb is missing — run: node connector/build-bundle.js');
    assert.ok(bundle['manifest.json'], 'manifest.json must be at the root of the archive');
    assert.deepEqual(Object.keys(bundle).sort(), ['README.md', 'icon.png', 'manifest.json', 'server/server.js', 'server/start.js', 'server/tools.json']);
  });

  test('is read without complaint by the system’s own zip tools, where there are any', (t) => {
    const unzipTool = spawnSync('unzip', ['-tq', BUNDLE], { encoding: 'utf8' });
    if (unzipTool.error) t.diagnostic('unzip not installed; skipped');
    else assert.equal(unzipTool.status, 0, unzipTool.stdout + unzipTool.stderr);
    const py = spawnSync('python3', ['-I', '-m', 'zipfile', '-t', BUNDLE], { encoding: 'utf8' });
    if (py.error) t.diagnostic('python3 not installed; skipped');
    else assert.equal(py.status, 0, py.stdout + py.stderr);
  });

  test('carries the CONTENT of its sources: a change to the helper, the tool list, the manifest or the icon without a rebuild fails here', () => {
    assert.ok(bundle);
    const sources = {
      'server/start.js': file('connector/start.js'),
      'server/server.js': file('connector/server.js'),
      'server/tools.json': file('connector/tools.json'),
      'icon.png': file('icons/icon-512.png'),
      'README.md': file('connector/bundle-readme.md')
    };
    for (const [name, want] of Object.entries(sources)) {
      assert.ok(bundle[name].equals(want), name + ' in the bundle is not what the source gives now. Run: node connector/build-bundle.js');
    }
    // The manifest in the bundle is connector/manifest.json plus the tool list, nothing else.
    const source = JSON.parse(file('connector/manifest.json').toString('utf8'));
    const { tools, ...rest } = manifest;
    assert.deepEqual(rest, source, 'manifest.json in the bundle differs from connector/manifest.json. Run: node connector/build-bundle.js');
    const names = JSON.parse(file('connector/tools.json').toString('utf8')).map((c) => c.name.replace(/\./g, '_')).concat('connector_status');
    assert.deepEqual(tools.map((t) => t.name), names, 'the manifest lists the helper’s tools');
    // And the build script agrees that it is current.
    const check = spawnSync(process.execPath, [path.join(REPO, 'connector', 'build-bundle.js'), '--check'], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  });

  test('the build writes an archive the reader here reads back identically, and writes the same bytes twice', () => {
    const { bundleEntries, writeZip } = require(path.join(REPO, 'connector', 'build-bundle.js'));
    const a = writeZip(bundleEntries());
    assert.ok(a.equals(writeZip(bundleEntries())), 'the build is reproducible');
    const back = unzip(a);
    bundleEntries().forEach((e) => assert.ok(back[e.name].equals(e.data), e.name));
  });

  test('the icon is a PNG', () => {
    assert.ok(bundle);
    assert.deepEqual([...bundle['icon.png'].subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });
});

describe('the manifest follows the published format (github.com/anthropics/mcpb, MANIFEST.md, version 0.3)', () => {
  // The top-level names the published schema allows; it rejects any other.
  const ALLOWED = ['$schema', 'dxt_version', 'manifest_version', 'name', 'display_name', 'version', 'description', 'long_description', 'author', 'repository', 'homepage', 'documentation', 'support', 'icon', 'icons', 'screenshots', 'localization', 'server', 'tools', 'tools_generated', 'prompts', 'prompts_generated', 'keywords', 'license', 'privacy_policies', 'compatibility', 'user_config', '_meta'];

  test('required fields, version 0.3, and no field the schema would reject', () => {
    assert.ok(manifest);
    for (const k of ['manifest_version', 'name', 'version', 'description', 'author', 'server']) assert.ok(manifest[k] !== undefined, k);
    assert.equal(manifest.manifest_version, '0.3');
    assert.equal(typeof manifest.author.name, 'string');
    Object.keys(manifest).forEach((k) => assert.ok(ALLOWED.includes(k), 'unknown top-level field ' + k));
    manifest.tools.forEach((t) => assert.deepEqual(Object.keys(t).sort().filter((k) => !['name', 'description'].includes(k)), [], 'a tool entry has only name and description'));
  });

  test('the server is a Node program the bundle contains, started the documented way', () => {
    const s = manifest.server;
    assert.equal(s.type, 'node');
    assert.ok(bundle[s.entry_point], 'entry_point is in the archive');
    assert.equal(s.mcp_config.command, 'node');
    assert.deepEqual(s.mcp_config.args, ['${__dirname}/' + s.entry_point]);
    assert.match(manifest.compatibility.runtimes.node, /^>=\d+/);
  });

  test('every setting the manifest hands the helper exists, is described, and is the one the helper reads', () => {
    const cfg = manifest.user_config;
    for (const [key, def] of Object.entries(cfg)) {
      assert.ok(['string', 'number', 'boolean', 'directory', 'file'].includes(def.type), key);
      assert.equal(typeof def.title, 'string', key);
      assert.equal(typeof def.description, 'string', key);
    }
    const env = manifest.server.mcp_config.env;
    for (const value of Object.values(env)) {
      const m = /^\$\{user_config\.([a-z_]+)\}$/.exec(value);
      assert.ok(m && cfg[m[1]], value + ' names a setting that is declared');
    }
    assert.deepEqual(Object.keys(env).sort(), ['CFT_PAIRING_CODE', 'CFT_PORT']);
    // The pairing code: a secret the person must give; the port: optional, with the helper's own default.
    assert.equal(cfg.pairing_code.sensitive, true);
    assert.equal(cfg.pairing_code.required, true);
    assert.equal(env.CFT_PAIRING_CODE, '${user_config.pairing_code}');
    assert.equal(cfg.port.type, 'number');
    assert.equal(cfg.port.default, 47821);
    assert.ok(cfg.port.min <= cfg.port.default && cfg.port.default <= cfg.port.max);
    assert.ok(!cfg.port.required);
    assert.match(file('connector/server.js').toString('utf8'), /const DEFAULT_PORT = 47821;/);
  });

  test('it makes no claim the helper does not keep: no network permission, no file access, no other tool', () => {
    assert.equal(manifest.user_config.directory, undefined);
    assert.ok(!('prompts' in manifest) && !('screenshots' in manifest));
  });
});

describe('one version', () => {
  test('the manifest, the helper, the app and the manual all say the same version', () => {
    const appVersion = /APP_VERSION\s*=\s*'([^']+)'/.exec(file('js/consts.js').toString('utf8'))[1];
    const { HELPER_VERSION } = require(path.join(REPO, 'connector', 'server.js'));
    assert.equal(manifest.version, appVersion, 'manifest.json version vs APP_VERSION');
    assert.equal(HELPER_VERSION, appVersion, 'the helper’s reported version vs APP_VERSION');
    assert.match(file('CHANGELOG.md').toString('utf8'), new RegExp('^## \\[' + appVersion.replace(/\./g, '\\.') + '\\]', 'm'));
  });
});

describe('the unpacked bundle runs', () => {
  test('started from where Claude Desktop would unpack it, with the settings as environment variables, it answers MCP', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cft-bundle-'));
    try {
      const files = unzip(fs.readFileSync(BUNDLE));
      for (const [name, data] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
        fs.writeFileSync(path.join(dir, name), data);
      }
      const m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
      const args = m.server.mcp_config.args.map((a) => a.replace('${__dirname}', dir));
      const net = require('node:net');
      const port = await new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
      const proc = spawn(process.execPath, args, { cwd: os.tmpdir(), env: Object.assign({}, process.env, { CFT_PAIRING_CODE: 'a-code-of-more-than-20-characters', CFT_PORT: String(port), HOME: dir, USERPROFILE: dir }), stdio: ['pipe', 'pipe', 'pipe'] });
      const lines = [];
      readline.createInterface({ input: proc.stdout }).on('line', (l) => lines.push(JSON.parse(l)));
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }) + '\n');
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
      const deadline = Date.now() + 8000;
      while (lines.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      proc.kill();
      assert.equal(lines.length, 2);
      assert.equal(lines[0].result.serverInfo.version, m.version);
      assert.deepEqual(lines[1].result.tools.map((t) => t.name), m.tools.map((t) => t.name));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/* 1.17.1: Claude Desktop's built-in Node.js loads the entry file through a launcher of its own, so `require.main` is not the entry
   file. server.js starts itself only when run directly, and stayed silent: Claude Desktop waited for `initialize` and gave up after two
   minutes (Windows, 1.17.0). The extension's entry point is start.js, which starts the helper however it is loaded. */
describe('the extension starts however its entry file is loaded', () => {
  const ask = (args) => new Promise((resolve) => {
    const p = spawn(process.execPath, args, { env: Object.assign({}, process.env, { CFT_PAIRING_CODE: 'abcdefghijklmnopqrstuvwx', CFT_PORT: '47898' }) });
    let out = '';
    p.stdout.on('data', (d) => { out += d; if (out.includes('\n')) { p.kill(); } });
    p.on('exit', () => resolve(out));
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }) + '\n');
    setTimeout(() => p.kill(), 4000);
  });
  const entry = path.join(__dirname, '..', '..', 'connector', 'start.js');
  test('run directly, start.js answers initialize', async () => {
    assert.match(await ask([entry]), /"id":0,"result"/);
  });
  test('loaded through a launcher (require), start.js still answers initialize', async () => {
    assert.match(await ask(['-e', 'require(process.argv[1])', entry]), /"id":0,"result"/);
  });
  test('the manifest points the extension at start.js', () => {
    const m = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'connector', 'manifest.json'), 'utf8'));
    assert.equal(m.server.entry_point, 'server/start.js');
  });
});
