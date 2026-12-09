#!/usr/bin/env node
import { randomBytes } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from 'fs';
import { dirname } from 'path';

const TOKENS_FILE = process.env.TOKENS_FILE || '/etc/web-adb-inspector-relay/tokens.json';
const TRAFFIC_LOG_PATH = process.env.TRAFFIC_LOG_PATH || '/var/lib/web-adb-inspector-relay/traffic.csv';

function loadStore() {
  if (!existsSync(TOKENS_FILE)) return { tokens: [] };
  const raw = JSON.parse(readFileSync(TOKENS_FILE, 'utf8'));
  if (Array.isArray(raw)) return { tokens: raw };
  return { tokens: Array.isArray(raw.tokens) ? raw.tokens : [] };
}

function saveStore(store) {
  mkdirSync(dirname(TOKENS_FILE), { recursive: true });
  writeFileSync(TOKENS_FILE, JSON.stringify(store, null, 2) + '\n', { mode: 0o640 });
  try { chmodSync(TOKENS_FILE, 0o640); } catch (_) {}
}

function generateToken() {
  return 'wai_' + randomBytes(24).toString('hex');
}

function formatBytes(b) {
  if (b < 1024) return b + ' B';
  if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
  if (b < 1024 * 1024 * 1024) return (b / (1024 * 1024)).toFixed(2) + ' MB';
  return (b / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

function printHelp() {
  console.log(`Usage: sudo relay-token <command> [args]

Commands:
  add <name>              Create a new named token (takes effect immediately)
  list                    List all tokens and their status
  rename <old> <new>      Rename an existing token (keeps the same token value)
  rotate <name>           Generate a new token value for an existing name
  revoke <name>           Revoke a named token immediately (no restart needed)
  delete <name>           Permanently remove a named token entry
  usage                   Show total relayed traffic grouped by token name`);
}

const [, , cmd, rawName, rawNewName] = process.argv;
const name = (rawName || '').trim();
const newName = (rawNewName || '').trim();

if (!cmd || cmd === '-h' || cmd === '--help') {
  printHelp();
  process.exit(0);
}

if (cmd === 'add') {
  if (!name) { console.error('Error: provide a token name, e.g. sudo relay-token add alice'); process.exit(1); }
  const store = loadStore();
  if (store.tokens.some((t) => t.name === name && !t.revoked)) {
    console.error(`Error: active token "${name}" already exists. Use "rotate ${name}" to replace it.`);
    process.exit(1);
  }
  const token = generateToken();
  store.tokens = store.tokens.filter((t) => t.name !== name);
  store.tokens.push({ name, token, createdAt: new Date().toISOString(), revoked: false });
  saveStore(store);
  console.log(`Created token for "${name}" (active immediately, no restart needed):\n\n  ${token}\n`);
  process.exit(0);
}

if (cmd === 'list') {
  const store = loadStore();
  if (store.tokens.length === 0) {
    console.log('No tokens configured yet. Run: sudo relay-token add <name>');
    process.exit(0);
  }
  console.log('NAME'.padEnd(18) + 'STATUS'.padEnd(10) + 'CREATED'.padEnd(26) + 'TOKEN');
  console.log('-'.repeat(106));
  for (const t of store.tokens) {
    const status = t.revoked ? 'revoked' : 'active';
    console.log(
      String(t.name).padEnd(18) +
      status.padEnd(10) +
      String(t.createdAt || '').padEnd(26) +
      (t.revoked ? '(revoked)' : t.token)
    );
  }
  process.exit(0);
}

if (cmd === 'rename') {
  if (!name || !newName) {
    console.error('Error: usage: sudo relay-token rename <old-name> <new-name>');
    process.exit(1);
  }
  const store = loadStore();
  const entry = store.tokens.find((t) => t.name === name);
  if (!entry) {
    console.error(`Error: token "${name}" not found.`);
    process.exit(1);
  }
  if (store.tokens.some((t) => t.name === newName)) {
    console.error(`Error: token "${newName}" already exists.`);
    process.exit(1);
  }
  entry.name = newName;
  entry.renamedAt = new Date().toISOString();
  saveStore(store);
  console.log(`Renamed token "${name}" -> "${newName}" (takes effect immediately, token value unchanged).`);
  process.exit(0);
}

if (cmd === 'rotate') {
  if (!name) { console.error('Error: provide a token name, e.g. sudo relay-token rotate alice'); process.exit(1); }
  const store = loadStore();
  const entry = store.tokens.find((t) => t.name === name);
  if (!entry) { console.error(`Error: token "${name}" not found.`); process.exit(1); }
  entry.token = generateToken();
  entry.revoked = false;
  entry.rotatedAt = new Date().toISOString();
  saveStore(store);
  console.log(`Rotated token for "${name}" (active immediately):\n\n  ${entry.token}\n`);
  process.exit(0);
}

if (cmd === 'revoke') {
  if (!name) { console.error('Error: provide a token name, e.g. sudo relay-token revoke alice'); process.exit(1); }
  const store = loadStore();
  const entry = store.tokens.find((t) => t.name === name);
  if (!entry) { console.error(`Error: token "${name}" not found.`); process.exit(1); }
  entry.revoked = true;
  entry.revokedAt = new Date().toISOString();
  saveStore(store);
  console.log(`Revoked token "${name}" (takes effect immediately for new connections).`);
  process.exit(0);
}

if (cmd === 'delete') {
  if (!name) { console.error('Error: provide a token name, e.g. sudo relay-token delete alice'); process.exit(1); }
  const store = loadStore();
  const before = store.tokens.length;
  store.tokens = store.tokens.filter((t) => t.name !== name);
  if (store.tokens.length === before) { console.error(`Error: token "${name}" not found.`); process.exit(1); }
  saveStore(store);
  console.log(`Deleted token "${name}".`);
  process.exit(0);
}

if (cmd === 'usage') {
  if (!existsSync(TRAFFIC_LOG_PATH)) {
    console.log(`No traffic log yet at ${TRAFFIC_LOG_PATH}`);
    process.exit(0);
  }
  const lines = readFileSync(TRAFFIC_LOG_PATH, 'utf8').trim().split('\n');
  if (lines.length <= 1) { console.log('Traffic log is empty.'); process.exit(0); }
  const header = lines[0].split(',');
  const idxType = header.indexOf('record_type');
  const idxToken = header.indexOf('token_name');
  const idxDur = header.indexOf('duration_sec');
  const idxMsgsIn = header.indexOf('msgs_in');
  const idxBytesIn = header.indexOf('bytes_in');
  const idxBytesOut = header.indexOf('bytes_out');
  const agg = new Map();
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(',');
    if (cols[idxType] !== 'client') continue;
    const key = (idxToken >= 0 && cols[idxToken]) ? cols[idxToken] : '(legacy)';
    const cur = agg.get(key) || { sessions: 0, durationSec: 0, msgs: 0, bytesIn: 0, bytesOut: 0 };
    cur.sessions++;
    cur.durationSec += parseInt(cols[idxDur] || '0', 10) || 0;
    cur.msgs += parseInt(cols[idxMsgsIn] || '0', 10) || 0;
    cur.bytesIn += parseInt(cols[idxBytesIn] || '0', 10) || 0;
    cur.bytesOut += parseInt(cols[idxBytesOut] || '0', 10) || 0;
    agg.set(key, cur);
  }
  console.log('TOKEN NAME'.padEnd(18) + 'CONNS'.padEnd(8) + 'DURATION'.padEnd(12) + 'MSGS'.padEnd(10) + 'IN'.padEnd(12) + 'OUT');
  console.log('-'.repeat(72));
  for (const [k, v] of agg) {
    console.log(
      k.padEnd(18) +
      String(v.sessions).padEnd(8) +
      (v.durationSec + 's').padEnd(12) +
      String(v.msgs).padEnd(10) +
      formatBytes(v.bytesIn).padEnd(12) +
      formatBytes(v.bytesOut)
    );
  }
  process.exit(0);
}

console.error(`Unknown command: ${cmd}`);
printHelp();
process.exit(1);
