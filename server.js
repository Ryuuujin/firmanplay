// Orbit TV Control - backend: ADB + scrcpy
const express = require('express');
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const { detectHdmi1 } = require('./hdmi-signal');

const HOST = process.env.HOST || '127.0.0.1'; // ganti 0.0.0.0 agar bisa diakses dari jaringan LAN
const PORT = process.env.PORT || 3000;
const DB = path.join(__dirname, 'devices.json');

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const GROUPS = ['regular', 'regularplus', 'vvip'];
const load = () => {
  try { return JSON.parse(fs.readFileSync(DB, 'utf8')).map((d) => ({ ...d, group: GROUPS.includes(d.group) ? d.group : 'regular' })); }
  catch { return []; }
};
const save = (d) => fs.writeFileSync(DB, JSON.stringify(d, null, 2));
const IP_RE = /^(\d{1,3}\.){3}\d{1,3}$/;
const serial = (d) => `${d.ip}:${d.port || 5555}`;
const uid = () => Math.random().toString(36).slice(2, 9);

const adb = (args, timeout = 8000) =>
  new Promise((resolve) =>
    execFile('adb', args, { timeout }, (err, so, se) =>
      resolve({ ok: !err, out: `${so || ''}${se || ''}`.trim() })
    )
  );

// ---- Preset scrcpy (butuh scrcpy >= 2.0) ----
const PRESETS = {
  performance: ['--max-size=1024', '--video-bit-rate=4M', '--max-fps=30', '--no-audio', '--video-buffer=0'],
  ultralight:  ['--max-size=800',  '--video-bit-rate=2M', '--max-fps=24', '--no-audio', '--video-buffer=0'],
  balanced:    ['--max-size=1280', '--video-bit-rate=8M', '--max-fps=60', '--no-audio'],
  quality:     ['--max-size=1920', '--video-bit-rate=16M', '--max-fps=60'],
};
const mirrors = new Map(); // id -> { proc, preset }

// ---- Aksi kontrol ----
const KEY_RE = /^KEYCODE_[A-Z0-9_]+$/;
const PKG_RE = /^[a-zA-Z][\w]*(\.[\w]+)+$/;
const TEXT_RE = /^[\w .@-]{1,100}$/;

function buildCommand(type, value) {
  switch (type) {
    case 'on':     return ['shell', 'input', 'keyevent', 'KEYCODE_WAKEUP'];
    case 'off':    return ['shell', 'input', 'keyevent', 'KEYCODE_SLEEP'];
    case 'key':    return KEY_RE.test(value) ? ['shell', 'input', 'keyevent', value] : null;
    case 'launch': return PKG_RE.test(value) ? ['shell', 'monkey', '-p', value, '-c', 'android.intent.category.LAUNCHER', '1'] : null;
    case 'text':   return TEXT_RE.test(value) ? ['shell', 'input', 'text', value.replace(/ /g, '%s')] : null;
    case 'reboot': return ['reboot'];
    default:       return null;
  }
}

async function run(d, type, value) {
  const s = serial(d);
  if (type === 'connect') return adb(['connect', s], 6000);
  const cmd = buildCommand(type, value);
  if (!cmd) return { ok: false, out: 'Perintah tidak valid' };
  let r = await adb(['-s', s, ...cmd]);
  if (!r.ok) { // coba sambungkan ulang lalu ulangi sekali
    await adb(['connect', s], 6000);
    r = await adb(['-s', s, ...cmd]);
  }
  return r;
}

// ---- API ----
app.get('/api/devices', (_, res) => res.json(load()));

app.post('/api/devices', (req, res) => {
  const list = load();
  const items = Array.isArray(req.body) ? req.body : [req.body];
  for (const it of items) {
    if (!IP_RE.test(it.ip || '')) continue;
    const port = Number(it.port) || 5555;
    if (list.some((d) => d.ip === it.ip && d.port === port)) continue;
    list.push({ id: uid(), name: String(it.name || `TV ${String(list.length + 1).padStart(2, '0')}`).slice(0, 40), ip: it.ip, port, group: GROUPS.includes(it.group) ? it.group : 'regular' });
  }
  save(list);
  res.json(list);
});

app.post('/api/groups/assign', (req, res) => {
  const { ids = [], group } = req.body;
  if (!GROUPS.includes(group)) return res.status(400).json({ ok: false, out: 'Grup tidak valid' });
  const list = load();
  list.forEach((d) => { if (ids.includes(d.id)) d.group = group; });
  save(list);
  res.json({ ok: true });
});

app.delete('/api/devices/:id', (req, res) => {
  const m = mirrors.get(req.params.id);
  if (m) m.proc.kill();
  save(load().filter((d) => d.id !== req.params.id));
  res.json({ ok: true });
});

app.get('/api/status', async (_, res) => {
  const list = load();
  const { out } = await adb(['devices']);
  const states = {};
  out.split('\n').slice(1).forEach((l) => {
    const [s, st] = l.trim().split(/\s+/);
    if (s && st) states[s] = st;
  });
  const result = await Promise.all(list.map(async (d) => {
    const st = states[serial(d)];
    const status = st === 'device' ? 'online' : st === 'unauthorized' ? 'unauthorized' : st === 'offline' ? 'offline' : 'disconnected';
    let awake = null;
    if (status === 'online') {
      const p = await adb(['-s', serial(d), 'shell', 'dumpsys', 'power'], 3000);
      const m = p.out.match(/mWakefulness=(\w+)/);
      if (m) awake = m[1] === 'Awake';
    }
    return { id: d.id, status, awake, mirror: mirrors.get(d.id)?.preset || null };
  }));
  res.json(result);
});

app.post('/api/devices/:id/action', async (req, res) => {
  const d = load().find((x) => x.id === req.params.id);
  if (!d) return res.status(404).json({ ok: false, out: 'TV tidak ditemukan' });
  res.json(await run(d, req.body.type, req.body.value));
});

// Deteksi sinyal HDMI 1 (best effort, lihat hdmi-signal.js)
app.get('/api/devices/:id/signal', async (req, res) => {
  const d = load().find((x) => x.id === req.params.id);
  if (!d) return res.status(404).json({ ok: false, out: 'TV tidak ditemukan' });
  const ping = await adb(['-s', serial(d), 'get-state'], 4000);
  if (!ping.ok) return res.json({ ok: false, out: 'TV tidak terhubung' });
  try {
    const sh = async (cmd) => (await adb(['-s', serial(d), 'shell', cmd], 10000)).out;
    res.json({ ok: true, ...(await detectHdmi1(sh)) });
  } catch (e) {
    res.json({ ok: false, out: e.message });
  }
});

app.post('/api/bulk', async (req, res) => {
  const { ids = [], type, value } = req.body;
  const list = load().filter((d) => ids.includes(d.id));
  const results = await Promise.all(list.map(async (d) => ({ id: d.id, ...(await run(d, type, value)) })));
  res.json(results);
});

app.post('/api/devices/:id/mirror', (req, res) => {
  const d = load().find((x) => x.id === req.params.id);
  if (!d) return res.status(404).json({ ok: false, out: 'TV tidak ditemukan' });
  const preset = PRESETS[req.body.preset] ? req.body.preset : 'performance';
  const old = mirrors.get(d.id);
  if (old) old.proc.kill();
  const proc = spawn('scrcpy', ['-s', serial(d), `--window-title=${d.name}`, ...PRESETS[preset]], { stdio: 'ignore' });
  proc.on('error', () => mirrors.delete(d.id));
  proc.on('exit', () => { if (mirrors.get(d.id)?.proc === proc) mirrors.delete(d.id); });
  mirrors.set(d.id, { proc, preset });
  res.json({ ok: true, out: `Mirror dimulai (${preset})` });
});

app.delete('/api/devices/:id/mirror', (req, res) => {
  const m = mirrors.get(req.params.id);
  if (m) m.proc.kill();
  res.json({ ok: true });
});

process.on('SIGINT', () => { mirrors.forEach((m) => m.proc.kill()); process.exit(0); });
app.listen(PORT, HOST, () => console.log(`CyberPS/FirmanPlay http://${HOST}:${PORT}`));