// hdmi-signal.js — deteksi sinyal HDMI 1 lewat ADB (best effort, tergantung merek TV).
//
// Pakai:
//   const { detectHdmi1 } = require('./hdmi-signal');
//   app.get('/api/devices/:id/signal', async (req, res) => {
//     try {
//       const sh = cmd => adbShell(req.params.id, cmd);   // <- ganti dengan helper adb Anda: kembalikan string output
//       res.json({ ok: true, ...(await detectHdmi1(sh)) });
//     } catch (e) { res.json({ ok: false, out: e.message }); }
//   });
//
// Respons: { signal: 'active'|'none'|'unknown', source?: string, resolution?: string, current?: boolean }

const safe = async (sh, cmd) => { try { return (await sh(cmd)) || ''; } catch { return ''; } };

async function detectHdmi1(sh, port = 1) {
  const [cec, tvin, top] = await Promise.all([
    safe(sh, 'dumpsys hdmi_control'),
    safe(sh, 'dumpsys tv_input'),
    safe(sh, 'dumpsys activity activities | grep -E "mResumedActivity|topResumedActivity"'),
  ]);

  // 1) Perangkat CEC di port 1 (Chromecast, STB, konsol, PC yang mendukung CEC)
  let source;
  const dev = new RegExp(`HdmiDeviceInfo\\{[^}]*portId=${port}\\b[^}]*\\}`, 'g');
  for (const m of cec.match(dev) || []) {
    const name = /displayName[=:]\s*([^,}]+)/i.exec(m);
    source = (name && name[1].trim()) || 'perangkat CEC';
    if (name) break;
  }

  // 2) Status input HDMI dari tv_input: cari baris HDMI yang menyebut port 1 lalu baca state-nya
  let state; // 'connected' | 'disconnected'
  for (const line of tvin.split('\n')) {
    if (!/hdmi/i.test(line)) continue;
    if (!new RegExp(`(hdmi[^\\w]?${port}\\b|port[=_ ]?${port}\\b|HW${port + 4}\\b)`, 'i').test(line)) continue;
    if (/CONNECTED_STANDBY|STATE_CONNECTED|state=0|state=1\b/.test(line) && !/DISCONNECTED/.test(line)) state = 'connected';
    else if (/DISCONNECTED|state=2/.test(line)) state = 'disconnected';
  }

  // 3) Apakah TV sedang menampilkan input HDMI?
  const current = /tvinput|passthrough|hdmi|livetv|tv\.input/i.test(top) ? true : top ? false : undefined;

  let signal = 'unknown';
  if (source || state === 'connected') signal = 'active';
  else if (state === 'disconnected') signal = 'none';
  else if (cec && /HdmiPortInfo/.test(cec)) signal = 'none'; // CEC aktif tapi tak ada perangkat di port ini

  return { signal, source, current };
}

module.exports = { detectHdmi1 };
