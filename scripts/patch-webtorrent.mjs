// Patches to WebTorrent (see each comment below).
//
// Patch 1: deeper per-peer request pipeline.
//
// WebTorrent keeps only ~1 second of data requested from each peer
// (2 + 1s x speed / 16 KB blocks). When round-trip time exceeds ~1 s (distant seeds,
// or your own upload filling the line), per-peer speed collapses to ~32 KB/s / (RTT - 1).
// qBittorrent/libtorrent queue several seconds' worth. We raise it to 1.5 s min / 3 s max.
//
// Runs automatically after `npm install` and before `npm run build`.
// Fails loudly if WebTorrent's code changed, so the patch can never silently stop applying.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const file = path.join(root, 'node_modules', 'webtorrent', 'lib', 'torrent.js')

const edits = [
  // Patch 1 (see header).
  ['const PIPELINE_MIN_DURATION = 0.5', 'const PIPELINE_MIN_DURATION = 1.5 // patched by scripts/patch-webtorrent.mjs (was 0.5)'],
  ['const PIPELINE_MAX_DURATION = 1\n', 'const PIPELINE_MAX_DURATION = 3 // patched by scripts/patch-webtorrent.mjs (was 1)\n'],

  // Patch 2: connection attempts get their own limit.
  // Stock WebTorrent counts in-flight connection attempts against the same maxConns (55) limit
  // as working connections. In big swarms most queued peers are stale, so failing attempts
  // (5 s timeout each) occupy most of the slots. Measured: 25-30 of 55 slots were always
  // pending attempts. Now: up to 40 attempts in flight, and working connections get all 55.
  ['const RECONNECT_WAIT = [1_000, 5_000, 15_000]', 'const RECONNECT_WAIT = [1_000, 5_000, 15_000]\nconst MAX_PENDING_CONNS = 40 // patched by scripts/patch-webtorrent.mjs'],
  ['this._numConns + this._numPending >= this.client.maxConns) {', 'this._numConns >= this.client.maxConns || this._numPending >= MAX_PENDING_CONNS) { // patched by scripts/patch-webtorrent.mjs (was: numConns + numPending >= maxConns)'],

  // Patch 3: stop dropping peers just because they choke us.
  // Stock WebTorrent disconnects any peer that has choked us for 5 s whenever other peers are
  // queued (always true in a big swarm). Seeds in popular swarms choke most leechers and rotate
  // every 10-30 s, so good seeds were dropped before ever unchoking us. Measured: 25 of 25
  // disconnects in a test were this rule. Now: only drop to make room when at maxConns, after 30 s.
  ['const CHOKE_TIMEOUT = 5_000', 'const CHOKE_TIMEOUT = 30_000 // patched by scripts/patch-webtorrent.mjs (was 5_000)'],
  ['if (this._numQueued > 2 * (this._numConns - this.numPeers) &&', 'if (this._numConns >= this.client.maxConns && this._numQueued > 2 * (this._numConns - this.numPeers) && // patched by scripts/patch-webtorrent.mjs: only drop to make room'],

  // Patch 4: stop retrying dead addresses forever.
  // Stock WebTorrent retries a failed address 3x over uTP, then re-adds it over TCP with the
  // retry count reset to 0, and when TCP runs out it re-adds it over TCP again, reset again:
  // an address is never dropped. In a big swarm most addresses from PEX/DHT are stale, so the
  // queue grew to 11k+, the 40 connection-attempt slots were full of dead peers, and new live
  // peers waited many minutes at the back of the queue. Now: an address that never answered
  // gets one try per transport (uTP, then TCP), then is ignored for 15 minutes even if PEX or
  // a tracker hands it to us again. Peers that did connect keep the normal backoff retries,
  // with the TCP fallback only once (from uTP), not in a loop.
  [`    const type = (this.client.utp && this._isIPv4(host)) ? 'utp' : 'tcp'
    const wasAdded = !!this._addPeer(peer, type, source)`,
   `    if (typeof peer === 'string' && this._deadUntil?.get(peer) > Date.now()) return false // patched by scripts/patch-webtorrent.mjs: recently unreachable
    const type = (this.client.utp && this._isIPv4(host)) ? 'utp' : 'tcp'
    const wasAdded = !!this._addPeer(peer, type, source)`],
  [`    conn.on('close', () => {
      if (this.destroyed) return

      if (peer.retries >= RECONNECT_WAIT.length) {
        if (this.client.utp) {`,
   `    let everConnected = false // patched by scripts/patch-webtorrent.mjs (patch 4)
    conn.once('connect', () => { everConnected = true })
    conn.on('close', () => {
      if (this.destroyed) return

      if (!everConnected) { // patched by scripts/patch-webtorrent.mjs (patch 4): never answered
        if (this.client.utp && peer.type === Peer.TYPE_UTP_OUTGOING) {
          const newPeer = this._addPeer(peer.addr, 'tcp', peer.source)
          if (newPeer) newPeer.retries = 0
        } else {
          if (!this._deadUntil) this._deadUntil = new Map()
          const now = Date.now()
          if (this._deadUntil.size > 50_000) for (const [a, t] of this._deadUntil) if (t < now) this._deadUntil.delete(a)
          this._deadUntil.set(peer.addr, now + 15 * 60_000)
        }
        return
      }

      if (peer.retries >= RECONNECT_WAIT.length) {
        if (this.client.utp && peer.type === Peer.TYPE_UTP_OUTGOING) { // patched by scripts/patch-webtorrent.mjs (was: if (this.client.utp)), so TCP fallback happens once`],

  // Patch 5: piece picking froze the app for seconds on big torrents.
  // With the 'rarest' strategy, every failed pick (piece already fully requested, ranked away
  // for a faster peer, ...) calls getRarestPiece again, which scans every piece in the torrent.
  // It may repeat that once per piece: O(pieces²). With 37,738 pieces this blocked the main
  // thread for up to 5.7 s (measured with a CPU profile), so requests stalled, peers went idle
  // and choked us. Now: a few rarest-first picks, then one walk through the remaining pieces
  // from a random start. Same pieces are eligible; the worst case is one pass instead of n.
  [`function getBlockPipelineLength (wire, duration) {`,
   `// patched by scripts/patch-webtorrent.mjs (patch 5): after RAREST_TRIES rarest-first picks fail,
// walk the range once from a random start instead of rescanning every piece per pick.
const RAREST_TRIES = 8
function makeLinearPicker (start, end) {
  const len = end - start + 1
  const off = Math.floor(Math.random() * len)
  let k = 0
  return filter => {
    while (k < len) { const i = start + (off + k++) % len; if (filter(i)) return i }
    return -1
  }
}

function getBlockPipelineLength (wire, duration) {`],
  [`const filter = genPieceFilterFunc(start, end, tried)

          while (tries < len) {
            piece = self._rarityMap.getRarestPiece(filter)`,
   `const filter = genPieceFilterFunc(start, end, tried)
          const linear = makeLinearPicker(start, end) // patched (patch 5)

          while (tries < len) {
            piece = tries < RAREST_TRIES ? self._rarityMap.getRarestPiece(filter) : linear(filter) // patched (patch 5)`],
  [`const filter = genPieceFilterFunc(start, end, tried, rank)

          while (tries < len) {
            piece = self._rarityMap.getRarestPiece(filter)`,
   `const filter = genPieceFilterFunc(start, end, tried, rank)
          const linear = makeLinearPicker(start, end) // patched (patch 5)

          while (tries < len) {
            piece = tries < RAREST_TRIES ? self._rarityMap.getRarestPiece(filter) : linear(filter) // patched (patch 5)`],

  // Patch 7: ban peers that send bad data.
  // Stock WebTorrent throws away a piece that fails its hash check but keeps every peer that
  // sent part of it, so a peer sending garbage can keep wasting downloads. Now each peer that
  // contributed to a bad piece gets a strike (3 if it was the only source, so it is certainly
  // the culprit; 1 if shared, since one bad block spoils the whole piece for everyone in it).
  // At 3 strikes its IP is disconnected and refused, outgoing and incoming, for this session.
  [`        self.pieces[index] = new Piece(piece.length)
        self.emit('warning', new Error(\`Piece \${index} failed verification\`))`,
   `        self.pieces[index] = new Piece(piece.length)
        self.emit('warning', new Error(\`Piece \${index} failed verification\`))
        // patched by scripts/patch-webtorrent.mjs (patch 7): strike the peers that sent it
        const sources = (piece.sources || []).filter(w => w && w.remoteAddress)
        for (const w of sources) {
          if (!self._strikes) self._strikes = new Map()
          const ip = w.remoteAddress
          const n = (self._strikes.get(ip) || 0) + (sources.length === 1 ? 3 : 1)
          self._strikes.set(ip, n)
          if (n >= 3) {
            if (!self._banned) self._banned = new Set()
            if (!self._banned.has(ip)) { self._banned.add(ip); self.emit('peerBanned', ip, n) }
            w.destroy()
          }
        }`],
  [`    if (typeof peer === 'string' && this._deadUntil?.get(peer) > Date.now()) return false // patched by scripts/patch-webtorrent.mjs: recently unreachable`,
   `    if (host && this._banned?.has(host)) return false // patched by scripts/patch-webtorrent.mjs (patch 7): sent bad data
    if (typeof peer === 'string' && this._deadUntil?.get(peer) > Date.now()) return false // patched by scripts/patch-webtorrent.mjs: recently unreachable`],
  [`  _addIncomingPeer (peer) {
    if (this.destroyed) return peer.destroy(new Error('torrent is destroyed'))`,
   `  _addIncomingPeer (peer) {
    if (this.destroyed) return peer.destroy(new Error('torrent is destroyed'))
    if (this._banned?.has(peer.conn?.remoteAddress)) return peer.destroy(new Error('banned: sent bad data')) // patched by scripts/patch-webtorrent.mjs (patch 7)`],

  // Patch 8: don't search for pieces we already have.
  // The piece filter only checks "does the peer have it", not "do we still need it", so for a
  // peer that unchoked us but only has pieces we already own, every search ran through all
  // pieces (finding ones we have, failing to request them, trying again) after every block
  // received from anyone. Profiled at ~half the engine's time. Now the filter skips pieces we
  // have, and a peer with nothing useful is not searched again for 1 s (a new 'have' from it
  // just waits up to a second to be used).
  [`      return i => i >= start && i <= end && !(i in tried) && wire.peerPieces.get(i) && (!rank || rank(i))`,
   `      return i => i >= start && i <= end && !(i in tried) && !self.bitfield.get(i) && wire.peerPieces.get(i) && (!rank || rank(i)) // patched by scripts/patch-webtorrent.mjs (patch 8): skip pieces we have`],
  [`    function validateWire () {
      if (wire.requests.length) return
`,
   `    function validateWire () {
      if (wire.requests.length) return
      if (wire._nothingUsefulUntil > Date.now()) return // patched by scripts/patch-webtorrent.mjs (patch 8)
`],
  [`      // TODO: wire failed to validate as useful; should we close it?`,
   `      wire._nothingUsefulUntil = Date.now() + 1000 // patched by scripts/patch-webtorrent.mjs (patch 8): nothing to ask this peer for
      // TODO: wire failed to validate as useful; should we close it?`]
]

// Patch 6: piece-availability map recounted everything on every new peer.
// RarityMap.recalculate() loops over every piece for every connected peer, and stock WebTorrent
// calls it whenever any peer connects or sends its piece list. With 37,738 pieces and ~100 peers
// that is ~4 million checks per event, and in a big swarm peers connect constantly: a CPU profile
// showed it taking 46% of the main thread. Now each peer's contribution is tracked and only the
// bytes of its bitfield that changed are applied. Same counts, a few thousand operations per event.
const rarityFile = path.join(root, 'node_modules', 'webtorrent', 'lib', 'rarity-map.js')
const rarityEdits = [
  [`    this._onWire = wire => {
      this.recalculate()
      this._initWire(wire)
    }`,
   `    this._onWire = wire => { // patched by scripts/patch-webtorrent.mjs (patch 6): no full recalculate per peer
      this._initWire(wire)
    }`],
  [`  _initWire (wire) {
    wire._onClose = () => {
      if (this.destroyed) return
      this._cleanupWireEvents(wire)
      for (let i = 0; i < this._numPieces; ++i) {
        this._pieces[i] -= wire.peerPieces.get(i)
      }
    }

    wire.on('have', this._onWireHave)
    wire.on('bitfield', this._onWireBitfield)
    wire.once('close', wire._onClose)
  }

  /**
   * Recalculates piece availability across all peers in the torrent.
   */
  recalculate () {
    this._pieces.fill(0)

    for (const wire of this._torrent.wires) {
      for (let i = 0; i < this._numPieces; ++i) {
        this._pieces[i] += wire.peerPieces.get(i)
      }
    }
  }`,
   `  // patched by scripts/patch-webtorrent.mjs (patch 6): each wire keeps a copy of the bitfield
  // that has been counted (wire._rarityCounted); events apply only the difference.
  _initWire (wire) {
    wire._rarityCounted = new Uint8Array(Math.ceil(this._numPieces / 8))
    wire._onRarityHave = index => {
      const b = index >> 3; const m = 0x80 >> (index & 7)
      if (index < this._numPieces && !(wire._rarityCounted[b] & m)) {
        wire._rarityCounted[b] |= m
        this._pieces[index] += 1
      }
    }
    wire._onRarityBitfield = () => this._syncWire(wire)
    wire._onClose = () => {
      if (this.destroyed) return
      this._cleanupWireEvents(wire)
      this._applyDiff(wire._rarityCounted, new Uint8Array(wire._rarityCounted.length))
      wire._rarityCounted.fill(0)
    }

    wire.on('have', wire._onRarityHave)
    wire.on('bitfield', wire._onRarityBitfield)
    wire.once('close', wire._onClose)
    this._syncWire(wire)
  }

  _syncWire (wire) {
    if (!wire._rarityCounted || !wire.peerPieces) return
    this._applyDiff(wire._rarityCounted, wire.peerPieces.buffer)
  }

  // Count bits set in \`next\` but not in \`counted\`, uncount the reverse, then counted = next.
  _applyDiff (counted, next) {
    const n = this._numPieces
    for (let b = 0; b < counted.length; b++) {
      const now = b < next.length ? next[b] : 0
      const old = counted[b]
      if (now === old) continue
      for (let k = 0; k < 8; k++) {
        const i = (b << 3) + k
        if (i >= n) break
        const m = 0x80 >> k
        if ((now & m) && !(old & m)) this._pieces[i] += 1
        else if ((old & m) && !(now & m)) this._pieces[i] -= 1
      }
      counted[b] = now
    }
  }

  /**
   * Recalculates piece availability across all peers in the torrent.
   */
  recalculate () {
    this._pieces.fill(0)
    for (const wire of this._torrent.wires) {
      if (!wire._rarityCounted) continue
      wire._rarityCounted.fill(0)
      this._syncWire(wire)
    }
  }`],
  [`    wire.removeListener('have', this._onWireHave)
    wire.removeListener('bitfield', this._onWireBitfield)`,
   `    wire.removeListener('have', wire._onRarityHave) // patched by scripts/patch-webtorrent.mjs (patch 6)
    wire.removeListener('bitfield', wire._onRarityBitfield)`]
]

function applyEdits (file, edits) {
  let src = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  let changed = 0
  for (const [from, to] of edits) {
    if (src.includes(to)) continue // already patched
    if (!src.includes(from)) {
      console.error(`patch-webtorrent: could not find "${from.trim()}" in ${file}.\nWebTorrent's code changed; review the patch before building.`)
      process.exit(1)
    }
    src = src.replace(from, () => to) // function form: no special meaning for $ in `to`
    changed++
  }
  if (changed) fs.writeFileSync(file, src)
  return changed
}
const changed = applyEdits(file, edits) + applyEdits(rarityFile, rarityEdits)
console.log(changed ? `patch-webtorrent: applied ${changed} change(s)` : 'patch-webtorrent: already applied')
