// Usage: node --env-file=.env scripts/trust-lag-probe.mjs [minutes]  (separate non-durable connection; does not disturb the worker)
// Non-durable 10-minute TRUST subscriber: lag = msg_queue_timestamp - actual_timestamp (0003 movements).
import net from 'node:net';
const MIN = Number(process.argv[2] ?? 10);
const s = net.connect(61618, 'publicdatafeeds.networkrail.co.uk');
let buf = ''; const lags = []; let frames = 0;
s.on('connect', () => s.write(`CONNECT\naccept-version:1.2\nhost:/\nlogin:${process.env.NR_USERNAME}\npasscode:${process.env.NR_PASSWORD}\nheart-beat:15000,0\n\n\0`));
s.on('data', (d) => {
  buf += d.toString('utf8');
  let i;
  while ((i = buf.indexOf('\0')) >= 0) {
    const f = buf.slice(0, i); buf = buf.slice(i + 1).replace(/^\n+/, '');
    const cmd = f.split('\n', 1)[0];
    if (cmd === 'CONNECTED') s.write('SUBSCRIBE\ndestination:/topic/TRAIN_MVT_ALL_TOC\nid:1\nack:auto\n\n\0');
    else if (cmd === 'ERROR') { console.error('stomp error:', (f.match(/^message:(.*)$/m)||[])[1]); process.exit(1); }
    else if (cmd === 'MESSAGE') {
      frames++;
      const body = f.slice(f.indexOf('\n\n') + 2);
      try { for (const m of JSON.parse(body)) if (m.header?.msg_type === '0003') {
        const q = Number(m.header.msg_queue_timestamp), a = Number(m.body.actual_timestamp);
        if (q && a) lags.push((q - a) / 1000);
      } } catch { /* non-JSON body: skip */ }
    }
  }
});
setInterval(() => s.write("\n"), 15000);
setTimeout(() => {
  s.write('DISCONNECT\n\n\0'); s.end();
  lags.sort((x, y) => x - y); const p = (k) => lags[Math.min(lags.length - 1, Math.floor(k * lags.length))];
  console.log(JSON.stringify({ minutes: MIN, frames, movements: lags.length, p10: p(0.1), p50: p(0.5), p90: p(0.9), p99: p(0.99), max: lags.at(-1), min: lags[0] }));
  process.exit(0);
}, MIN * 60000);
