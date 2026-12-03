// Download engine. Runs in an Electron utility process (started by main.js), so however busy
// WebTorrent gets, the window's main thread stays free to respond to clicks.
import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import WebTorrent from 'webtorrent'
import parseTorrent, { toMagnetURI, toTorrentFile } from 'parse-torrent'

// A single peer's socket failing (uTP reset, TCP reset, broken pipe...) is routine in a big swarm.
// WebTorrent/utp-native occasionally emit such an error with no listener attached, which would
// otherwise crash the engine. Log those and carry on; anything else is a real bug: report it.
const NETWORK_ERR = /^(UTP_E|UTP_UNKNOWN|ECONNRESET|ECONNREFUSED|ECONNABORTED|EPIPE|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EADDRNOTAVAIL)/
process.on('uncaughtException', err => {
  const code = err?.code || err?.message || ''
  if (NETWORK_ERR.test(code)) {
    try { log(null, 'debug', `Ignored peer socket error: ${code}`) } catch {}
    return
  }
  console.error(err)
  try { log(null, 'error', err?.stack || String(err)); send('error', 'Engine error: ' + (err?.message || err)) } catch {}
})

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const HISTORY = 300 // seconds of graph history
const LOG_MAX = 200

// ---------- settings ----------

// Client-level options (changing these restarts the engine; torrents resume automatically).
// Limits are applied live.
const DEFAULTS = {
  downloadLimit: 0, // KB/s, 0 = unlimited
  uploadLimit: 0,
  torrentPort: 0, // 0 = random each launch
  dhtPort: 0,
  maxConns: 55,
  dht: true,
  lsd: true,
  utPex: true,
  utp: true,
  natUpnp: true,
  natPmp: true,
  webSeeds: true,
  secure: 1, // 0 = off, 1 = prefer encryption w/ plaintext fallback, 2 = require RC4
  seedOutgoingConnections: true,
  blocklist: '',
  // Defaults for new torrents
  strategy: 'rarest',
  uploads: 10,
  alwaysChokeSeeders: true,
  maxWebConns: 4,
  addUID: false,
  skipVerify: false,
  storeCacheSlots: 20,
  extraTrackers: '',
  stopWhenDone: false,
  lastFolder: ''
}
const RESTART_KEYS = ['torrentPort', 'dhtPort', 'maxConns', 'dht', 'lsd', 'utPex', 'utp', 'natUpnp', 'natPmp', 'webSeeds', 'secure', 'seedOutgoingConnections', 'blocklist']

const dataDir = () => process.env.TORRENT_DATA_DIR // set by main.js
const settingsFile = () => path.join(dataDir(), 'settings.json')
const torrentsFile = () => path.join(dataDir(), 'torrents.json')

function readJSON (file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return fallback }
}
function writeJSON (file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = file + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, file)
}

let settings = { ...DEFAULTS }
// records: everything we need to (re)start a torrent. Saved to disk so the list survives restarts.
// { infoHash, name, magnet, torrentFile(base64), path, opts, stopped, deselected:[], addedAt, doneAt }
let records = new Map()
const saveRecords = () => writeJSON(torrentsFile(), [...records.values()])

// Resume data: the bitfield of verified pieces, saved so a restart doesn't re-hash the whole
// torrent (147 GB = 37k pieces read and SHA-1'd). WebTorrent trusts it and spot-checks one or
// two pieces per file. Only saved once the torrent is ready, i.e. after the startup check.
function snapshotBitfields () {
  let changed = false
  for (const t of client?.torrents || []) {
    const r = t.__rec
    if (!r || !t.ready || !t.bitfield) continue
    const b64 = Buffer.from(t.bitfield.buffer).toString('base64')
    if (r.bitfield !== b64) { r.bitfield = b64; changed = true }
  }
  return changed
}
const saveResume = () => { if (snapshotBitfields()) saveRecords() }

// ---------- runtime state ----------

let client
const stats = new Map() // infoHash -> per-torrent live stats
const globalHist = { down: [], up: [], peers: [] }
let expanded = new Set() // torrents whose details panel is open (only those get heavy stats)
const globalLog = []

function pushHist (h, d, u, p) {
  h.down.push(d); h.up.push(u); h.peers.push(p)
  if (h.down.length > HISTORY) { h.down.shift(); h.up.shift(); h.peers.shift() }
}
function log (st, level, msg) {
  const entry = { t: Date.now(), level, msg: String(msg) }
  const arr = st ? st.log : globalLog
  arr.push(entry)
  if (arr.length > LOG_MAX) arr.shift()
}

function newStats () {
  return {
    trackers: new Map(), // url -> { status, seeders, leechers, peers, lastOk, lastError, error, announces }
    hookedTracker: null,
    discovered: { tracker: 0, dht: 0, lsd: 0, ut_pex: 0, manual: 0, incoming: 0 },
    dhtAnnounces: 0,
    lastDhtAnnounce: null,
    incomingEver: 0,
    failedPieces: 0,
    bannedPeers: 0,
    hist: { down: [], up: [], peers: [] },
    log: [],
    started: Date.now()
  }
}

// ---------- engine ----------

function clientOpts () {
  const o = {
    torrentPort: Number(settings.torrentPort) || 0,
    dhtPort: Number(settings.dhtPort) || 0,
    maxConns: Number(settings.maxConns) || 55,
    lsd: settings.lsd,
    utPex: settings.utPex,
    utp: settings.utp,
    natUpnp: settings.natUpnp,
    natPmp: settings.natPmp,
    webSeeds: settings.webSeeds,
    secure: Number(settings.secure),
    seedOutgoingConnections: settings.seedOutgoingConnections,
    downloadLimit: settings.downloadLimit > 0 ? settings.downloadLimit * 1024 : -1,
    uploadLimit: settings.uploadLimit > 0 ? settings.uploadLimit * 1024 : -1
  }
  if (!settings.dht) o.dht = false
  if (settings.blocklist.trim()) o.blocklist = settings.blocklist.trim()
  return o
}

function startClient () {
  client = new WebTorrent(clientOpts())
  client.on('error', err => { log(null, 'error', err.message); send('error', err.message) })
  if (client.dht) {
    client.dht.on('ready', () => log(null, 'info', 'DHT bootstrapped'))
    client.dht.on('warning', err => log(null, 'warn', 'DHT: ' + err.message))
  }
  client.on('listening', () => log(null, 'info', `Listening on TCP${client.utp ? '/uTP' : ''} port ${client.torrentPort}`))
  for (const r of records.values()) if (!r.stopped) startTorrent(r)
}

function restartClient () {
  return new Promise(resolve => {
    const old = client
    saveResume()
    client = null
    stats.clear()
    old.destroy(() => { startClient(); resolve() })
  })
}

// WebTorrent doesn't expose per-tracker results, so we give each tracker a thin proxy of the
// tracker client whose emit() tags events with that tracker's URL. Read-only; the tracker code
// never writes to its client, only reads and emits.
function hookTrackerClient (st, trackerClient) {
  if (!trackerClient || st.hookedTracker === trackerClient) return
  st.hookedTracker = trackerClient
  for (const tr of trackerClient._trackers || []) {
    const url = tr.announceUrl
    if (!st.trackers.has(url)) st.trackers.set(url, { status: 'contacting', seeders: null, leechers: null, peers: 0, announces: 0, lastOk: null, lastError: null, error: '' })
    const real = tr.client
    if (real.__isProxy) continue
    const proxy = Object.create(real)
    proxy.__isProxy = true
    proxy.emit = (ev, ...args) => {
      const s = st.trackers.get(url)
      if (s) {
        if (ev === 'update') {
          s.status = 'ok'; s.announces++; s.lastOk = Date.now(); s.error = ''
          if (args[0]?.complete != null) s.seeders = args[0].complete
          if (args[0]?.incomplete != null) s.leechers = args[0].incomplete
          log(st, 'info', `${url}: ${s.seeders ?? '?'} seeders, ${s.leechers ?? '?'} leechers`)
        } else if (ev === 'peer') {
          s.peers++
        } else if (ev === 'warning' || ev === 'error') {
          s.status = 'error'; s.lastError = Date.now(); s.error = args[0]?.message || String(args[0])
          log(st, 'warn', `${url}: ${s.error}`)
        }
      }
      return real.emit(ev, ...args)
    }
    tr.client = proxy
  }
}

let patched = false
function patchTorrentProto (t) {
  if (patched) return
  patched = true
  const proto = Object.getPrototypeOf(t)
  const orig = proto._startDiscovery
  proto._startDiscovery = function (...a) {
    const r = orig.apply(this, a)
    try { this.emit('_discovery') } catch {}
    return r
  }
}

function startTorrent (r) {
  const st = newStats()
  const extra = parseTrackerList(r.opts.extraTrackers).ok
  const opts = {
    path: r.path,
    strategy: r.opts.strategy,
    uploads: Number(r.opts.uploads) || 10,
    alwaysChokeSeeders: r.opts.alwaysChokeSeeders,
    maxWebConns: Number(r.opts.maxWebConns) || 4,
    addUID: r.opts.addUID,
    skipVerify: r.opts.skipVerify,
    storeCacheSlots: Number(r.opts.storeCacheSlots) || 0,
    deselect: true, // we select files ourselves so per-file deselect works
    announce: extra
  }
  if (r.opts.private) opts.private = true

  if (r.bitfield && !r.opts.skipVerify) opts.bitfield = Buffer.from(r.bitfield, 'base64')

  const id = r.torrentFile ? Buffer.from(r.torrentFile, 'base64') : r.magnet
  const t = client.add(id, opts)
  patchTorrentProto(t)
  stats.set(r.infoHash, st)
  t.__rec = r

  t.on('_discovery', () => {
    const d = t.discovery
    if (!d) return
    st.discoveryStarted = st.discoveryStarted || Date.now()
    hookTrackerClient(st, d.tracker)
    // Trackers get recreated when the listening port changes; hook the new one too.
    const proto = Object.getPrototypeOf(d)
    if (!proto.__patched) {
      proto.__patched = true
      const origCreate = proto._createTracker
      proto._createTracker = function (...a) {
        const tc = origCreate.apply(this, a)
        try { this.emit('_trackerCreated', tc) } catch {}
        return tc
      }
    }
    d.on('_trackerCreated', tc => hookTrackerClient(st, tc))
    d.on('peer', (_p, source) => { st.discovered[source] = (st.discovered[source] || 0) + 1 })
    log(st, 'info', `Discovery started (DHT ${t.private ? 'off — private torrent' : client.dht ? 'on' : 'off'}, ${t.announce.length} trackers)`)
  })
  t.on('peerBanned', ip => { st.bannedPeers++; log(st, 'warn', `Banned ${ip}: sent data for pieces that failed verification`) })
  t.on('dhtAnnounce', () => { st.dhtAnnounces++; st.lastDhtAnnounce = Date.now(); log(st, 'info', 'Announced to DHT') })
  t.on('warning', err => {
    const m = err?.message || String(err)
    if (/failed verification/.test(m)) st.failedPieces++
    // Tracker warnings are already logged per tracker by the proxy.
    if (!/tracker|announce|websocket|connection error/i.test(m)) log(st, 'warn', m)
  })
  t.on('error', err => { log(st, 'error', err.message); send('error', `${r.name || r.infoHash}: ${err.message}`) })
  // LSD only finds peers on your own LAN, so "none" there is normal.
  t.on('noPeers', src => log(st, src === 'lsd' ? 'debug' : 'warn', `No peers found via ${src} yet`))
  t.on('metadata', () => {
    log(st, 'info', `Got metadata: ${t.files.length} files, ${t.pieces.length} pieces of ${t.pieceLength} bytes${t.private ? ', PRIVATE torrent' : ''}`)
    r.name = t.name
    saveRecords()
    // Cache the metadata so restarts don't need peers to fetch it again. Keep only the magnet's
    // own trackers in the cached file; added trackers live in r.opts so they can be removed.
    if (!r.torrentFile) {
      Promise.all([parseTorrent(r.magnet), parseTorrent(Buffer.from(t.torrentFile))]).then(([base, full]) => {
        full.announce = base.announce || []
        r.torrentFile = Buffer.from(toTorrentFile(full)).toString('base64')
        saveRecords()
      }).catch(err => log(st, 'warn', `Could not cache metadata: ${err.message}`))
    }
  })
  t.on('ready', () => {
    const skip = new Set(r.deselected || [])
    t.files.forEach((f, i) => { if (!skip.has(i)) f.select() })
    log(st, 'info', `Ready. ${(t.progress * 100).toFixed(1)}% already on disk`)
  })
  t.on('wire', (wire, addr) => {
    if (/Incoming/.test(wire.type)) { st.incomingEver++; st.discovered.incoming++ }
    log(st, 'debug', `Connected ${addr || ''} (${wire.type})`)
  })
  t.on('done', () => {
    if (!r.doneAt) { r.doneAt = Date.now(); saveRecords() }
    log(st, 'info', 'Download complete')
    send('done', t.name)
    if (r.opts.stopWhenDone) stopTorrent(r.infoHash)
  })
  return t
}

async function stopTorrent (infoHash) {
  const r = records.get(infoHash)
  const t = await client.get(infoHash)
  if (r) {
    r.stopped = true
    if (t?.ready) { r.progress = t.progress; r.length = t.length; r.bitfield = Buffer.from(t.bitfield.buffer).toString('base64') }
    saveRecords()
  }
  if (t) await new Promise(res => t.destroy({ destroyStore: false }, res))
  stats.delete(infoHash)
}

// ---------- snapshots ----------

function clientName (wire) {
  const v = wire.peerExtendedHandshake?.v
  if (v) return typeof v === 'string' ? v : Buffer.from(v).toString('utf8')
  const id = wire.peerId ? Buffer.from(wire.peerId, 'hex').toString('latin1') : ''
  const m = /^-([A-Za-z~]{2})(\w{4})-/.exec(id)
  return m ? `${m[1]} ${m[2]}` : ''
}

// Bits set per byte value: counting a bitfield a byte at a time is ~8x fewer steps.
const POPCOUNT = new Uint8Array(256).map((_, i) => { let c = 0; for (let x = i; x; x >>= 1) c += x & 1; return c })
function countBits (bf, n) {
  if (!bf) return 0
  const buf = bf.buffer; const full = Math.min(n >> 3, buf.length)
  let c = 0
  for (let b = 0; b < full; b++) c += POPCOUNT[buf[b]]
  for (let i = full << 3; i < n; i++) if (bf.get(i)) c++
  return c
}

function detail (t, st) {
  const nPieces = t.pieces?.length || 0
  const peersBySource = {}
  for (const p of t._peers?.values?.() || []) peersBySource[p.source || 'unknown'] = (peersBySource[p.source || 'unknown'] || 0) + 1

  const wires = t.wires.map(w => ({
    addr: w.remoteAddress ? `${w.remoteAddress}:${w.remotePort}` : '(webrtc)',
    type: w.type,
    client: clientName(w),
    progress: nPieces ? countBits(w.peerPieces, nPieces) / nPieces : 0,
    down: w.downloadSpeed(),
    up: w.uploadSpeed(),
    downloaded: w.downloaded,
    uploaded: w.uploaded,
    peerChoking: w.peerChoking,
    amChoking: w.amChoking,
    peerInterested: w.peerInterested,
    amInterested: w.amInterested,
    encrypted: w._encryptionMethod === 2,
    requests: w.requests?.length || 0
  }))

  // Piece map + availability, bucketed to at most 400 cells.
  let have = []
  let avail = []
  if (nPieces) {
    // Per-piece peer counts, kept up to date by WebTorrent's rarity map (no per-wire scan).
    const rarity = t._rarityMap?._pieces
    const cells = Math.min(400, nPieces)
    for (let c = 0; c < cells; c++) {
      const from = Math.floor(c * nPieces / cells)
      const to = Math.max(from + 1, Math.floor((c + 1) * nPieces / cells))
      let h = 0; let minA = Infinity
      for (let i = from; i < to; i++) {
        if (t.bitfield.get(i)) h++
        const a = rarity?.[i] || 0
        if (a < minA) minA = a
      }
      have.push(h / (to - from))
      avail.push(minA === Infinity ? 0 : minA)
    }
  }

  // Per-file progress from the piece bitfield (WebTorrent's own file.progress goes negative
  // for small files that share a piece with another file).
  const fileProgress = f => {
    if (f.done || !f.length) return f.done ? 1 : 0
    let have = 0
    for (let i = f._startPiece; i <= f._endPiece; i++) if (t.bitfield.get(i)) have++
    return have / (f._endPiece - f._startPiece + 1)
  }
  const files = (t.files || []).map((f, i) => ({
    i, name: f.path, length: f.length, progress: fileProgress(f),
    selected: !(t.__rec.deselected || []).includes(i)
  }))

  const added = new Set(parseTrackerList(t.__rec.opts.extraTrackers).ok)
  const trackers = [...st.trackers.entries()].map(([url, s]) => ({ url, ...s, added: added.has(url) }))
  // Before discovery starts (e.g. while checking files), list the known trackers as waiting.
  for (const url of t.announce || []) {
    if (!st.trackers.has(url)) trackers.push({ url, status: 'waiting', seeders: null, leechers: null, peers: 0, lastOk: null, lastError: null, error: '', added: added.has(url) })
  }

  return {
    trackers,
    wires,
    files,
    have,
    avail,
    peersBySource,
    discovered: st.discovered,
    hist: st.hist,
    log: st.log.slice(-100),
    dhtAnnounces: st.dhtAnnounces,
    lastDhtAnnounce: st.lastDhtAnnounce,
    failedPieces: st.failedPieces,
    pieceLength: t.pieceLength,
    pieces: nPieces,
    queued: t._queue?.length || 0,
    connecting: Math.max(0, (t._numConns || 0) - t.wires.length),
    magnet: t.magnetURI || t.__rec.magnet,
    strategy: t.strategy
  }
}

// Metadata known but not ready yet = checking existing files on disk.
const isVerifying = t => !t.ready && !!t.info

function diagnose (t, st) {
  const out = []
  // While existing data is being checked, WebTorrent hasn't contacted anyone yet: nothing to diagnose.
  if (isVerifying(t)) return out
  const trackers = [...st.trackers.values()]
  const okTrackers = trackers.filter(s => s.status === 'ok')
  const maxSeeds = Math.max(-1, ...okTrackers.map(s => s.seeders ?? -1))
  const maxLeech = Math.max(-1, ...okTrackers.map(s => s.leechers ?? -1))
  // Time since peer discovery actually started (not since the torrent was added).
  if (!st.discoveryStarted) return out
  const age = (Date.now() - st.discoveryStarted) / 1000
  const dhtNodes = client.dht?._rpc?.nodes?.count?.() ?? 0

  if (t.private) {
    out.push('Private torrent: the torrent itself forbids DHT and peer exchange, so peers only come from its tracker.')
    if (!okTrackers.length && trackers.some(s => s.status === 'error')) {
      out.push('The private tracker is rejecting or not answering. Magnets copied from private sites usually lack your personal passkey — use the .torrent/announce URL from your account.')
    }
  }
  const hasTrackers = trackers.length > 0 || (t.announce || []).length > 0
  if (!hasTrackers && (t.private || !client.dht)) out.push('No trackers and DHT unavailable — there is no way to find peers.')
  if (!hasTrackers && !t.private && client.dht) out.push('This torrent has no trackers; relying on DHT only (can take a minute or two). You can add trackers in the Trackers tab.')
  if (trackers.length && !okTrackers.length && age > 20) out.push('No tracker has answered. Check that Torrent.exe is allowed through Windows Firewall, or add extra trackers in Options.')
  if (okTrackers.length && maxSeeds === 0 && !t.done) out.push(`Trackers report 0 seeders${maxLeech > 0 ? ` and ${maxLeech} leechers` : ''}: nobody currently has the complete file. You can only get pieces other leechers have.`)
  if (client.dht && !t.private && dhtNodes < 10 && age > 30) out.push(`DHT has only ${dhtNodes} nodes — UDP may be blocked by a firewall.`)
  if (t.wires.length && t.wires.every(w => w.peerChoking) && !t.done && age > 30) out.push('Connected, but every peer is choking you (not sending). Usually temporary; peers favor those who upload to them.')
  if (t.wires.length > 3 && st.incomingEver === 0 && age > 120) out.push('No incoming connections so far — your port is probably not reachable (NAT/firewall). Outgoing still works, but you reach fewer peers. Set a fixed port in Options and forward it, or enable UPnP.')
  // A few failed pieces are normal in a big public swarm (bad pieces are discarded and fetched
  // again, never written). Only warn when they are a noticeable share of what was downloaded.
  if (st.failedPieces >= 3 && st.failedPieces * (t.pieceLength || 0) > 0.01 * Math.max(1, t.downloaded)) {
    out.push(`${st.failedPieces} pieces failed verification and were re-downloaded${st.bannedPeers ? `; ${st.bannedPeers} peer(s) sending bad data were banned` : ''}.`)
  }
  if (!t.ready && t.wires.length === 0 && age > 60 && !out.length) out.push('Still looking for peers to get the metadata from. If this persists, the torrent is likely dead.')
  return out
}

function snapshot () {
  const list = []
  let gd = 0; let gu = 0; let gp = 0
  for (const r of records.values()) {
    const base = { infoHash: r.infoHash, name: r.name || r.infoHash, path: r.path, stopped: !!r.stopped, opts: r.opts, addedAt: r.addedAt }
    const t = client?.torrents.find(x => x.infoHash === r.infoHash)
    const st = stats.get(r.infoHash)
    if (!t || !st) { list.push({ ...base, state: r.stopped ? 'stopped' : 'starting', progress: r.progress ?? (r.doneAt ? 1 : 0), length: r.length || 0 }); continue }

    pushHist(st.hist, t.downloadSpeed, t.uploadSpeed, t.numPeers)
    gd += t.downloadSpeed; gu += t.uploadSpeed; gp += t.numPeers

    const selectedDone = t.files.length > 0 && t.files.every((f, i) => f.done || (r.deselected || []).includes(i))
    const item = {
      ...base,
      state: isVerifying(t) ? 'verifying' : !t.ready ? 'metadata' : (t.done || selectedDone) ? 'seeding' : t.paused ? 'paused' : 'downloading',
      private: !!t.private,
      progress: t.progress,
      downloaded: t.downloaded,
      uploaded: t.uploaded,
      length: t.length || 0,
      ratio: t.downloaded ? t.uploaded / t.downloaded : 0,
      downloadSpeed: t.downloadSpeed,
      uploadSpeed: t.uploadSpeed,
      peers: t.numPeers,
      seeds: t.wires.filter(w => t.pieces?.length && w.peerPieces && countBits(w.peerPieces, t.pieces.length) === t.pieces.length).length,
      timeRemaining: t.timeRemaining,
      diagnosis: diagnose(t, st),
      spark: st.hist.down.slice(-60)
    }
    if (expanded.has(r.infoHash)) item.detail = detail(t, st)
    list.push(item)
  }
  pushHist(globalHist, gd, gu, gp)

  return {
    torrents: list,
    global: {
      down: gd,
      up: gu,
      peers: gp,
      hist: globalHist,
      port: client?.torrentPort,
      dhtPort: client?.dhtPort,
      dhtNodes: client?.dht?._rpc?.nodes?.count?.() ?? null,
      dhtEnabled: !!client?.dht,
      utp: !!client?.utp,
      nat: !!client?.natTraversal,
      log: globalLog.slice(-50)
    }
  }
}

// ---------- link to main.js ----------
// main.js forwards each window.api call here as { type: 'call', id, method, args } and relays
// our events to the window. Handlers are registered under the same names the window uses.
const handlers = new Map()
const ipcMain = { handle: (name, fn) => handlers.set(name, fn) }

function send (channel, data) {
  process.parentPort.postMessage({ type: 'event', channel, data })
}

ipcMain.handle('get-settings', () => ({ settings, defaults: DEFAULTS }))

ipcMain.handle('set-settings', async (_e, next) => {
  const clean = {}
  for (const k of Object.keys(DEFAULTS)) {
    if (!(k in next)) continue
    const type = typeof DEFAULTS[k]
    if (type === 'boolean') clean[k] = !!next[k]
    else if (type === 'number') { const n = Number(next[k]); if (Number.isFinite(n) && n >= 0) clean[k] = n }
    else clean[k] = String(next[k])
  }
  if (clean.strategy && !['rarest', 'sequential'].includes(clean.strategy)) delete clean.strategy
  if ('secure' in clean && ![0, 1, 2].includes(clean.secure)) delete clean.secure

  const needsRestart = RESTART_KEYS.some(k => k in clean && clean[k] !== settings[k])
  settings = { ...settings, ...clean }
  writeJSON(settingsFile(), settings)
  client.throttleDownload(settings.downloadLimit > 0 ? settings.downloadLimit * 1024 : -1)
  client.throttleUpload(settings.uploadLimit > 0 ? settings.uploadLimit * 1024 : -1)
  if (needsRestart) { log(null, 'info', 'Restarting engine to apply settings'); await restartClient() }
  return { restarted: needsRestart }
})

// btih is 40 hex chars or 32 base32 chars.
function magnetInfoHash (magnet) {
  const m = /xt=urn:btih:([a-zA-Z0-9]+)/i.exec(magnet)
  if (!m) return null
  const h = m[1]
  if (/^[0-9a-f]{40}$/i.test(h)) return h.toLowerCase()
  if (/^[a-z2-7]{32}$/i.test(h)) {
    const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
    let bits = ''
    for (const c of h.toUpperCase()) bits += alpha.indexOf(c).toString(2).padStart(5, '0')
    let hex = ''
    for (let i = 0; i < 160; i += 4) hex += parseInt(bits.slice(i, i + 4), 2).toString(16)
    return hex
  }
  return null
}

const TORRENT_OPT_KEYS =['strategy', 'uploads', 'alwaysChokeSeeders', 'maxWebConns', 'addUID', 'skipVerify', 'storeCacheSlots', 'extraTrackers', 'stopWhenDone', 'private']

// Reads and validates a .torrent file. Returns what we need to create a record.
async function loadTorrentFile (file) {
  const st = fs.statSync(file, { throwIfNoEntry: false })
  if (!st || !st.isFile()) throw new Error(`File not found: ${file}`)
  if (st.size > 20 * 1024 * 1024) throw new Error('That .torrent file is too large (over 20 MB) to be real')
  const buf = fs.readFileSync(file)
  let parsed
  try { parsed = await parseTorrent(buf) } catch (e) { throw new Error(`Not a valid .torrent file: ${e.message}`) }
  if (!parsed?.infoHash || !parsed.info) throw new Error('Not a valid .torrent file')
  return {
    infoHash: parsed.infoHash,
    name: parsed.name || path.basename(file, '.torrent'),
    magnet: toMagnetURI(parsed),
    torrentFile: buf.toString('base64')
  }
}

// Accepts a magnet link or a path to a .torrent file (quotes from "Copy as path" are fine).
ipcMain.handle('add', async (_e, { magnet: input, folder, opts }) => {
  input = typeof input === 'string' ? input.trim().replace(/^"(.*)"$/, '$1') : ''
  if (typeof folder !== 'string' || !folder) throw new Error('Pick a download folder')

  let src
  if (input.startsWith('magnet:?')) {
    const infoHash = magnetInfoHash(input)
    if (!infoHash) throw new Error('Magnet has no valid BitTorrent info hash')
    src = { infoHash, name: new URLSearchParams(input.slice(8)).get('dn') || '', magnet: input }
  } else if (/\.torrent$/i.test(input)) {
    src = await loadTorrentFile(input)
  } else {
    throw new Error('Paste a magnet link or a .torrent file path, or drop a .torrent file onto the box')
  }
  const { infoHash } = src

  const o = {}
  for (const k of TORRENT_OPT_KEYS) o[k] = opts?.[k] ?? settings[k]

  if (records.has(infoHash)) {
    const r = records.get(infoHash)
    if (!r.stopped) throw new Error(`Already added: ${r.name || infoHash}`)
    r.stopped = false; r.path = folder; r.opts = o
    if (src.torrentFile) r.torrentFile = src.torrentFile
  } else {
    records.set(infoHash, { ...src, path: folder, opts: o, stopped: false, deselected: [], addedAt: Date.now() })
  }
  settings.lastFolder = folder
  writeJSON(settingsFile(), settings)
  saveRecords()
  startTorrent(records.get(infoHash))
  return infoHash
})

// Parse a pasted tracker list (one per line, spaces/commas also fine, blank lines ignored).
function parseTrackerList (text) {
  const urls = String(text || '').split(/[\s,]+/).map(s => s.trim()).filter(Boolean)
  const ok = []; const bad = []
  for (const u of urls) {
    try {
      const p = new URL(u)
      if (!['udp:', 'http:', 'https:', 'ws:', 'wss:'].includes(p.protocol) || !p.hostname) { bad.push(u); continue }
      // UDP trackers ignore the path, so udp://host:port/announce == udp://host:port
      ok.push(p.protocol === 'udp:' ? `udp://${p.host}` : u.replace(/\/$/, ''))
    } catch { bad.push(u) }
  }
  return { ok: [...new Set(ok)], bad }
}

// WebTorrent has no API to change trackers on a live torrent, so we restart it.
// That's quick: metadata is cached and pieces on disk are re-checked.
async function restartTorrent (r) {
  const t = await client.get(r.infoHash)
  if (t) await new Promise(res => t.destroy({ destroyStore: false }, res))
  stats.delete(r.infoHash)
  if (!r.stopped) startTorrent(r)
}

ipcMain.handle('add-trackers', async (_e, infoHash, text) => {
  const r = records.get(infoHash)
  if (!r) throw new Error('Unknown torrent')
  const { ok, bad } = parseTrackerList(text)
  if (!ok.length) throw new Error(bad.length ? `No valid tracker URLs (rejected: ${bad.slice(0, 3).join(', ')})` : 'Paste one or more tracker URLs')
  const current = parseTrackerList(r.opts.extraTrackers).ok
  const t = await client.get(infoHash)
  const existing = new Set([...current, ...parseTrackerList((t?.announce || []).join('\n')).ok])
  const added = ok.filter(u => !existing.has(u))
  r.opts.extraTrackers = [...current, ...added].join('\n')
  saveRecords()
  if (added.length) await restartTorrent(r)
  return { added: added.length, skipped: ok.length - added.length, bad }
})

ipcMain.handle('remove-tracker', async (_e, infoHash, url) => {
  const r = records.get(infoHash)
  if (!r) return
  const current = parseTrackerList(r.opts.extraTrackers).ok
  if (!current.includes(url)) throw new Error('Only trackers you added can be removed; the others come from the torrent itself')
  r.opts.extraTrackers = current.filter(u => u !== url).join('\n')
  saveRecords()
  await restartTorrent(r)
})

ipcMain.handle('stop',(_e, infoHash) => stopTorrent(infoHash))

ipcMain.handle('start', (_e, infoHash) => {
  const r = records.get(infoHash)
  if (!r || !r.stopped) return
  r.stopped = false; saveRecords()
  startTorrent(r)
})

ipcMain.handle('remove', async (_e, infoHash) => {
  await stopTorrent(infoHash) // files on disk are kept
  records.delete(infoHash)
  saveRecords()
})

ipcMain.handle('open-folder', (_e, infoHash) => {
  const r = records.get(infoHash)
  return r?.path || null // main.js opens it
})

ipcMain.handle('set-expanded', (_e, list) => { expanded = new Set(Array.isArray(list) ? list : []) })

ipcMain.handle('set-strategy', async (_e, infoHash, strategy) => {
  if (!['rarest', 'sequential'].includes(strategy)) return
  const r = records.get(infoHash)
  if (r) { r.opts.strategy = strategy; saveRecords() }
  const t = await client.get(infoHash)
  if (t) t.strategy = strategy // read live by the piece picker
})

ipcMain.handle('select-file', async (_e, infoHash, index, selected) => {
  const r = records.get(infoHash)
  if (!r) return
  const set = new Set(r.deselected || [])
  selected ? set.delete(index) : set.add(index)
  r.deselected = [...set]
  saveRecords()
  const t = await client.get(infoHash)
  const f = t?.files?.[index]
  if (f) selected ? f.select() : f.deselect()
})

ipcMain.handle('copy-magnet', async (_e, infoHash) => {
  const t = await client.get(infoHash)
  return t?.magnetURI || records.get(infoHash)?.magnet || ''
})

process.parentPort.on('message', async e => {
  const m = e.data
  if (m?.type === 'call') {
    try {
      const fn = handlers.get(m.method)
      if (!fn) throw new Error(`Unknown action: ${m.method}`)
      const result = await fn(null, ...(m.args || []))
      process.parentPort.postMessage({ type: 'reply', id: m.id, result })
    } catch (err) {
      process.parentPort.postMessage({ type: 'reply', id: m.id, error: err?.message || String(err) })
    }
  } else if (m?.type === 'shutdown') {
    try { saveResume() } catch {}
    if (client) client.destroy(() => process.exit(0))
    else process.exit(0)
  }
})

settings = { ...DEFAULTS, ...readJSON(settingsFile(), {}) }
records = new Map(readJSON(torrentsFile(), []).map(r => [r.infoHash, r]))
startClient()
setInterval(() => { if (client) send('update', snapshot()) }, 1000)
setInterval(saveResume, 30_000) // so a crash loses at most 30 s of resume data
// Stall detector: a blocked engine thread stalls every peer connection, so log any stall.
let lastTick = Date.now()
setInterval(() => {
  const now = Date.now(); const stall = now - lastTick - 250; lastTick = now
  if (stall > 500) {
    const msg = `Download engine was blocked for ${(stall / 1000).toFixed(1)} s`
    log(null, 'warn', msg)
    for (const st of stats.values()) log(st, 'warn', msg)
  }
}, 250)
