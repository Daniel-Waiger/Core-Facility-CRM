#!/usr/bin/env node
/* build-bundle.js — packs the helper into connector/dist/core-facility-connector.mcpb, the file a
 * facility manager installs in Claude Desktop. No dependencies and nothing to install.
 *
 *     node connector/build-bundle.js            write connector/dist/core-facility-connector.mcpb
 *     node connector/build-bundle.js --check    exit 1 if the committed bundle is out of date
 *
 * An .mcpb ("MCP bundle", formerly .dxt) is a ZIP archive with manifest.json at its top level
 * (github.com/anthropics/mcpb, README.md and MANIFEST.md). The official `mcpb pack` tool writes one;
 * this script writes the same layout with Node's own zlib so nothing has to be installed. The
 * archive is reproducible: entries in a fixed order, a fixed date, no machine-specific fields, so
 * the same sources always give the same file on one Node version.
 *
 * What goes in (and why each is here):
 *     manifest.json        connector/manifest.json, with the tool list filled in from tools.json
 *     icon.png             icons/icon-512.png
 *     README.md            connector/bundle-readme.md
 *     server/start.js      connector/start.js (the entry point: it always starts the helper)
 *     server/server.js     connector/server.js
 *     server/tools.json    connector/tools.json
 * test/unit/connector-bundle.test.js fails whenever the committed file differs in CONTENT from what
 * these sources would give now (timestamps are not compared), so a change to the helper cannot be
 * released without rebuilding it.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'dist', 'core-facility-connector.mcpb');

const read = (rel) => fs.readFileSync(path.join(ROOT, rel));

// The files of the bundle, in the order they are written, as { name, data }.
function bundleEntries() {
  const manifest = JSON.parse(read('connector/manifest.json').toString('utf8'));
  const { loadTools } = require('./server.js');
  manifest.tools = loadTools().tools.map((t) => ({ name: t.name, description: t.description }));
  return [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n') },
    { name: 'icon.png', data: read('icons/icon-512.png') },
    { name: 'README.md', data: read('connector/bundle-readme.md') },
    { name: 'server/start.js', data: read('connector/start.js') },
    { name: 'server/server.js', data: read('connector/server.js') },
    { name: 'server/tools.json', data: read('connector/tools.json') }
  ];
}

/* ---------------- A small ZIP writer and reader (deflate, UTF-8 names, no extras) ---------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const DOS_TIME = 0;                              // 00:00:00
const DOS_DATE = ((1980 - 1980) << 9) | (1 << 5) | 1;   // 1980-01-01, the format's own "no date"
const UNIX_FILE_MODE = (0o100644 << 16) >>> 0;   // an ordinary file, rw-r--r--

function writeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const crc = crc32(data);
    const packed = zlib.deflateRawSync(data, { level: 9 });
    const stored = packed.length >= data.length;
    const body = stored ? data : packed;
    const method = stored ? 0 : 8;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);                  // version needed to extract
    local.writeUInt16LE(0x0800, 6);              // flags: names are UTF-8
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);     // made by: Unix, spec 2.0
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);                // extra field length
    central.writeUInt16LE(0, 32);                // comment length
    central.writeUInt16LE(0, 34);                // disk number
    central.writeUInt16LE(0, 36);                // internal attributes
    central.writeUInt32LE(UNIX_FILE_MODE, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);

    offset += local.length + nameBuf.length + body.length;
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}

// Reads the archive back through its central directory, checking every checksum: { name: Buffer }.
function readZip(buf) {
  const files = {};
  let end = -1;
  for (let i = buf.length - 22; i >= 0; i--) if (buf.readUInt32LE(i) === 0x06054b50) { end = i; break; }
  if (end < 0) throw new Error('not a zip file: no end-of-archive record');
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(at) !== 0x02014b50) throw new Error('bad central directory');
    const method = buf.readUInt16LE(at + 10);
    const crc = buf.readUInt32LE(at + 16);
    const csize = buf.readUInt32LE(at + 20);
    const usize = buf.readUInt32LE(at + 24);
    const nameLen = buf.readUInt16LE(at + 28);
    const extraLen = buf.readUInt16LE(at + 30);
    const commentLen = buf.readUInt16LE(at + 32);
    const local = buf.readUInt32LE(at + 42);
    const name = buf.toString('utf8', at + 46, at + 46 + nameLen);
    const dataAt = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const body = buf.subarray(dataAt, dataAt + csize);
    const data = method === 0 ? Buffer.from(body) : method === 8 ? zlib.inflateRawSync(body) : null;
    if (!data) throw new Error('unsupported compression method ' + method + ' for ' + name);
    if (data.length !== usize || crc32(data) !== crc) throw new Error('checksum mismatch for ' + name);
    files[name] = data;
    at += 46 + nameLen + extraLen + commentLen;
  }
  return files;
}

// Which files of an existing bundle differ in content from what the sources give now ([] = current).
function staleFiles(zipBuffer) {
  const have = readZip(zipBuffer);
  const want = bundleEntries();
  const problems = [];
  for (const { name, data } of want) {
    if (!have[name]) problems.push(name + ' is missing');
    else if (!have[name].equals(data)) problems.push(name + ' differs');
  }
  Object.keys(have).forEach((n) => { if (!want.some((w) => w.name === n)) problems.push(n + ' is not expected'); });
  return problems;
}

function main() {
  if (process.argv.includes('--check')) {
    let problems;
    try { problems = staleFiles(fs.readFileSync(OUT)); } catch (e) { problems = [e.message]; }
    if (problems.length) {
      process.stderr.write('The bundle is out of date (' + problems.join('; ') + '). Run: node connector/build-bundle.js\n');
      process.exit(1);
    }
    process.stdout.write('The bundle is current.\n');
    return;
  }
  const zip = writeZip(bundleEntries());
  readZip(zip);                                  // refuse to write anything we cannot read back
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, zip);
  process.stdout.write('Wrote ' + path.relative(process.cwd(), OUT) + ' (' + zip.length + ' bytes)\n');
}

module.exports = { bundleEntries, writeZip, readZip, staleFiles, crc32, OUT };
if (require.main === module) main();
