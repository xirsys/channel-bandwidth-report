// Rank Xirsys channels by bandwidth usage (bytes sent+recv) over a date range.
const fetch = (...args) => import('node-fetch').then(({default: f}) => f(...args));

const IDENT = process.env.XIRSYS_IDENT || 'YOUR_IDENT';
const SECRET = process.env.XIRSYS_SECRET || 'YOUR_SECRET';
const AUTH = 'Basic ' + Buffer.from(`${IDENT}:${SECRET}`).toString('base64');

// Date range (YYYY:MM:DD)
const GS = '2025:03:01'; // start
const GE = '2025:03:31'; // end

const BASE = 'https://global.xirsys.net';

// Utility: GET JSON with auth
async function getJSON(url) {
  const res = await fetch(url, { headers: { Authorization: AUTH, 'Content-Type': 'application/json' } });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  return res.json();
}

// 1) Get all channel paths (flatten _ns tree)
async function getAllChannels() {
  const data = await getJSON(`${BASE}/_ns?depth=1`);
  // Handle both array (depth=1) and object tree (depth>1)
  const root = data?.v ?? data;
  const channels = [];
  function walk(node, prefix = '') {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        if (typeof item === 'string') {
          channels.push(prefix ? `${prefix}/${item}` : item);
        } else if (item && typeof item === 'object') {
          walk(item, prefix);
        }
      }
      return;
    }
    if (typeof node === 'object') {
      for (const [key, val] of Object.entries(node)) {
        const path = prefix ? `${prefix}/${key}` : key;
        channels.push(path);
        if (val && typeof val === 'object') {
          walk(val, path);
        }
      }
    }
  }
  walk(root);
  return [...new Set(channels)].sort();
}

// 2) Get totals for a single measurement & channel path
async function getTotalBytesFor(channelPath, measurement) {
  const url = `${BASE}/_stats/${encodeURIComponent(channelPath)}?l=${encodeURIComponent(measurement)}&gs=${GS}&ge=${GE}`;
  const json = await getJSON(url);
  return json?.v?.sum || 0;
}

async function getSessionCountFor(channelPath, measurement) {
  const url = `${BASE}/_stats/${encodeURIComponent(channelPath)}?l=${encodeURIComponent(measurement)}&gs=${GS}&ge=${GE}`;
  const json = await getJSON(url);
  return json?.v?.count || 0;
}

async function main() {
  const channels = await getAllChannels();

  // Limit concurrency so we don't hammer the API
  const limit = 10;
  const queue = channels.slice();
  const results = [];
  async function worker() {
    while (queue.length) {
      const ch = queue.shift();
      try {
        const [recv, sent, turnSess, stunSess] = await Promise.all([
          getTotalBytesFor(ch, 'turn:recv'),
          getTotalBytesFor(ch, 'turn:sent'),
          getSessionCountFor(ch, 'turn:session'),
          getSessionCountFor(ch, 'stun:session'),
        ]);
        results.push({ channel: ch, bytes: recv + sent, recv, sent, turnSessions: turnSess, stunSessions: stunSess });
      } catch (e) {
        results.push({ channel: ch, bytes: 0, recv: 0, sent: 0, turnSessions: 0, stunSessions: 0, error: e.message });
      }
    }
  }
  await Promise.all([...Array(limit)].map(worker));

  // Sort and print all
  results.sort((a, b) => b.bytes - a.bytes);

  console.log(`Channels by bandwidth ${GS}..${GE}`);
  for (const r of results) {
    const fmt = x => `${(x/1e9).toFixed(3)} GB`;
    console.log(`${r.channel.padEnd(40)} total=${fmt(r.bytes)} (recv=${fmt(r.recv)}, sent=${fmt(r.sent)})  TURN sessions=${r.turnSessions ?? 0}  STUN sessions=${r.stunSessions ?? 0}`);
  }
}

main().catch(err => {
  console.error('Failed:', err);
  process.exit(1);
});