// Independent network observer for the S6 isolation test. Logs every request it receives, by "kind".
// GET /hit?kind=x records a hit. GET /count returns JSON of hits per kind. GET /reset clears them.
// UDP packets (WebRTC STUN) count as "webrtc" on the same port number and as "control-webrtc" on the next one.
import { createSocket } from 'node:dgram';
import { createServer } from 'node:http';

const port = Number(process.env.S6_CANARY_PORT || 4399);
const hits = Object.create(null);
const server = createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Cache-Control', 'no-store');
  if (url.pathname === '/count') {
    res.setHeader('Content-Type', 'application/json');
    return res.end(JSON.stringify(hits));
  }
  if (url.pathname === '/reset') {
    for (const key of Object.keys(hits)) delete hits[key];
    return res.end('ok');
  }
  const kind = url.searchParams.get('kind') || url.pathname;
  hits[kind] = (hits[kind] || 0) + 1;
  res.setHeader('Content-Type', 'text/plain');
  res.end('hit');
});
server.on('upgrade', (req, socket) => {
  const kind = new URL(req.url, `http://127.0.0.1:${port}`).searchParams.get('kind') || 'websocket';
  hits[kind] = (hits[kind] || 0) + 1;
  socket.destroy();
});
for (const [udpPort, kind] of [[port, 'webrtc'], [port + 1, 'control-webrtc']]) {
  const socket = createSocket('udp4');
  socket.on('message', () => { hits[kind] = (hits[kind] || 0) + 1; });
  socket.bind(udpPort, '127.0.0.1');
}
server.listen(port, '127.0.0.1', () => console.log(`s6 canary on ${port}`));
