'use strict'
const $ = id => document.getElementById(id)
const msg = text => { $('msg').textContent = text || '' }
const cleanErr = e => String(e?.message || e).replace(/^Error invoking remote method '[\w-]+': (Error: )?/, '')

// Tiny DOM helper. Everything goes through textContent, so torrent/peer data can't inject HTML.
function h (tag, props, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue
    if (k === 'class') el.className = v
    else if (k === 'style') el.style.cssText = v
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k in el) el[k] = v
    else el.setAttribute(k, v)
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid))
  return el
}

// ---------- formatting ----------
function bytes (n) {
  if (!Number.isFinite(n)) return '–'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (Math.abs(n) >= 1024 && i < u.length - 1) { n /= 1024; i++ }
  return n.toFixed(i ? 1 : 0) + ' ' + u[i]
}
const speed = n => bytes(n) + '/s'
function eta (ms) {
  if (!Number.isFinite(ms) || ms <= 0) return ''
  const s = Math.round(ms / 1000)
  const d = Math.floor(s / 86400); const hh = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60)
  return d ? `${d}d ${hh}h` : hh ? `${hh}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`
}
const ago = t => t ? eta(Date.now() - t) + ' ago' : 'never'
const time = t => new Date(t).toLocaleTimeString()
const pct = p => (p * 100).toFixed(1) + '%'

// ---------- option definitions ----------
const CLIENT_FIELDS = [
  ['downloadLimit', 'number', 'Download limit (KB/s)', '0 = unlimited. Applied immediately.'],
  ['uploadLimit', 'number', 'Upload limit (KB/s)', '0 = unlimited. Too low a limit makes peers choke you.'],
  ['torrentPort', 'number', 'Listening port', '0 = random each launch. Use a fixed port if you forward it on your router.'],
  ['dhtPort', 'number', 'DHT port', '0 = random.'],
  ['maxConns', 'number', 'Max connections per torrent', 'Default 55.'],
  ['secure', 'select', 'Protocol encryption', 'Hides BitTorrent traffic from simple ISP throttling. "Require" refuses unencrypted peers (fewer peers).', [[0, 'Off'], [1, 'Prefer (fallback to plain)'], [2, 'Require']]],
  ['dht', 'check', 'DHT', 'Find peers without trackers. Needed for tracker-less magnets.'],
  ['utPex', 'check', 'Peer exchange (PEX)', 'Connected peers tell you about other peers.'],
  ['lsd', 'check', 'Local peer discovery', 'Find peers on your LAN.'],
  ['utp', 'check', 'uTP (UDP transport)', 'Many peers only accept uTP.'],
  ['natUpnp', 'check', 'UPnP port mapping', 'Ask your router to open the port so peers can connect to you.'],
  ['natPmp', 'check', 'NAT-PMP port mapping', 'Same idea, for routers that use NAT-PMP.'],
  ['webSeeds', 'check', 'Web seeds', 'Download from HTTP mirrors listed in the torrent.'],
  ['seedOutgoingConnections', 'check', 'Connect out while seeding', 'If off, finished torrents only accept incoming peers.'],
  ['blocklist', 'text', 'IP blocklist', 'Optional: URL or file path to a P2P/DAT blocklist (gzip OK).']
]
const TORRENT_FIELDS = [
  ['strategy', 'select', 'Piece order', '"Rarest first" is best for swarm health; "Sequential" lets you preview media sooner.', [['rarest', 'Rarest first'], ['sequential', 'Sequential']]],
  ['uploads', 'number', 'Upload slots', 'How many peers you upload to at once. Default 10.'],
  ['maxWebConns', 'number', 'Connections per web seed', 'Default 4.'],
  ['storeCacheSlots', 'number', 'Piece cache (pieces in RAM)', 'Default 20. 0 = off.'],
  ['extraTrackers', 'textarea', 'Extra trackers', 'Added to every new public torrent. One URL per line — you can paste a whole public tracker list. Ignored for private torrents.'],
  ['stopWhenDone', 'check', 'Stop when done', 'Don\'t seed after the download finishes.'],
  ['alwaysChokeSeeders', 'check', 'Don\'t upload to seeders', 'Seeders don\'t need data. Leave on.'],
  ['addUID', 'check', 'Put in info-hash subfolder', 'Avoids name collisions between torrents.'],
  ['skipVerify', 'check', 'Skip verifying existing files', 'Faster resume, but trusts whatever is on disk.'],
  ['private', 'check', 'Force private mode', 'Disable DHT and PEX for this torrent even if it isn\'t marked private.']
]

function buildFields (grid, fields, values, prefix) {
  grid.replaceChildren(...fields.map(([key, type, label, help, choices]) => {
    const id = prefix + key
    let input
    if (type === 'check') input = h('input', { type: 'checkbox', id, checked: !!values[key] })
    else if (type === 'select') input = h('select', { id }, choices.map(([v, l]) => h('option', { value: v, selected: String(values[key]) === String(v) }, l)))
    else if (type === 'textarea') input = h('textarea', { id, rows: 4, spellcheck: false, value: values[key] ?? '' })
    else input = h('input', { id, type: type === 'number' ? 'number' : 'text', min: type === 'number' ? 0 : null, value: values[key] ?? '' })
    if (type === 'check') {
      return h('div', { class: 'field check' }, input, h('div', {}, h('label', { htmlFor: id }, label), h('div', { class: 'help' }, help)))
    }
    return h('div', { class: 'field' }, h('label', { htmlFor: id }, label), input, h('div', { class: 'help' }, help))
  }))
}
function readFields (fields, prefix) {
  const out = {}
  for (const [key, type, , , choices] of fields) {
    const el = $(prefix + key)
    if (type === 'check') out[key] = el.checked
    else if (type === 'number') out[key] = Number(el.value) || 0
    else if (type === 'select') out[key] = typeof choices[0][0] === 'number' ? Number(el.value) : el.value
    else out[key] = el.value
  }
  return out
}

let settings = {}
let defaults = {}
async function loadSettings () {
  ({ settings, defaults } = await window.api.getSettings())
  buildFields($('settingsGrid'), [...CLIENT_FIELDS, ...TORRENT_FIELDS.filter(f => f[0] !== 'private')], settings, 's_')
  buildFields($('addOptsGrid'), TORRENT_FIELDS, { ...settings, private: false }, 'a_')
  $('settingsGrid').prepend(h('div', { class: 'dim', style: 'grid-column: 1/-1' }, 'Engine options. Changing network options briefly restarts the engine; running torrents pick up where they left off. The bottom group sets defaults for new torrents.'))
  if (!$('folder').value) $('folder').value = settings.lastFolder || ''
}

$('optsBtn').onclick = () => { $('settings').classList.toggle('hidden'); $('addOpts').classList.add('hidden') }
$('addOptsBtn').onclick = () => { $('addOpts').classList.toggle('hidden'); $('settings').classList.add('hidden') }
$('saveSettings').onclick = async () => {
  $('settingsMsg').textContent = 'Saving…'
  try {
    const r = await window.api.setSettings(readFields([...CLIENT_FIELDS, ...TORRENT_FIELDS.filter(f => f[0] !== 'private')], 's_'))
    await loadSettings()
    $('settingsMsg').textContent = r.restarted ? 'Saved — engine restarted.' : 'Saved.'
  } catch (e) { $('settingsMsg').textContent = cleanErr(e) }
}
$('resetSettings').onclick = () => {
  buildFields($('settingsGrid'), [...CLIENT_FIELDS, ...TORRENT_FIELDS.filter(f => f[0] !== 'private')], defaults, 's_')
  $('settingsMsg').textContent = 'Defaults loaded — press Save to apply.'
}

$('browse').onclick = async () => {
  const f = await window.api.pickFolder()
  if (f) $('folder').value = f
}
$('add').onclick = async () => {
  msg('')
  try {
    await window.api.add($('magnet').value, $('folder').value, readFields(TORRENT_FIELDS, 'a_'))
    $('magnet').value = ''
  } catch (e) { msg(cleanErr(e)) }
}
$('magnet').addEventListener('keydown', e => { if (e.key === 'Enter') $('add').click() })

// Add several .torrent files in one go; report any that fail without stopping the rest.
async function addTorrentFiles (paths) {
  msg('')
  if (!$('folder').value) { msg('Pick a download folder first'); return }
  const errors = []
  for (const p of paths) {
    try { await window.api.add(p, $('folder').value, readFields(TORRENT_FIELDS, 'a_')) } catch (e) { errors.push(cleanErr(e)) }
  }
  msg(errors.join(' · '))
}

$('openTorrent').onclick = async () => {
  const paths = await window.api.pickTorrentFiles()
  if (paths.length) addTorrentFiles(paths)
}

// Drag and drop: only the magnet box accepts drops. Everywhere else drops are refused
// (and never allowed to navigate the window to the dropped file).
const zone = $('magnet')
const inZone = e => e.target === zone
window.addEventListener('dragover', e => {
  e.preventDefault()
  e.dataTransfer.dropEffect = inZone(e) ? 'copy' : 'none'
})
window.addEventListener('drop', e => e.preventDefault())
zone.addEventListener('dragenter', () => zone.classList.add('dropping'))
zone.addEventListener('dragleave', () => zone.classList.remove('dropping'))
zone.addEventListener('drop', e => {
  e.preventDefault()
  zone.classList.remove('dropping')
  const files = [...(e.dataTransfer?.files || [])]
  const torrents = files.filter(f => /\.torrent$/i.test(f.name)).map(f => window.api.pathForFile(f)).filter(Boolean)
  if (torrents.length) addTorrentFiles(torrents)
  else if (files.length) msg('Only .torrent files can be dropped here')
  else {
    // Dropped text (e.g. a magnet link dragged from a browser)
    const text = e.dataTransfer.getData('text/plain').trim()
    if (text.startsWith('magnet:?')) { $('magnet').value = text; $('add').click() }
  }
})

window.api.onError(e => msg(e))
window.api.onDone(name => new Notification('Download complete', { body: name }))

// ---------- graphs ----------
function setupCanvas (c) {
  const dpr = window.devicePixelRatio || 1
  const w = c.clientWidth; const hgt = c.clientHeight
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(hgt * dpr)) {
    c.width = Math.round(w * dpr); c.height = Math.round(hgt * dpr)
  }
  const ctx = c.getContext('2d')
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, w, hgt)
  return { ctx, w, h: hgt }
}
const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim()

function niceMax (v) {
  if (v <= 0) return 1
  const p = Math.pow(10, Math.floor(Math.log10(v)))
  for (const m of [1, 2, 5, 10]) if (v <= m * p) return m * p
  return 10 * p
}

// series: [{ data, color, fill, axis: 'left'|'right' }]
function drawGraph (canvas, series, { axes = true, points = 300, leftFmt = speed, rightFmt = n => String(Math.round(n)) } = {}) {
  if (!canvas.clientWidth) return
  const { ctx, w, h: H } = setupCanvas(canvas)
  const padL = axes ? 62 : 0; const padR = axes ? 34 : 0; const padT = axes ? 8 : 1; const padB = axes ? 16 : 1
  const gw = w - padL - padR; const gh = H - padT - padB
  const leftMax = niceMax(Math.max(0, ...series.filter(s => s.axis !== 'right').flatMap(s => s.data)))
  const rightMax = niceMax(Math.max(0, ...series.filter(s => s.axis === 'right').flatMap(s => s.data)))

  if (axes) {
    ctx.strokeStyle = css('--line'); ctx.fillStyle = css('--dim'); ctx.font = '10px system-ui'; ctx.lineWidth = 1
    for (let i = 0; i <= 4; i++) {
      const y = padT + gh - (gh * i / 4) + 0.5
      ctx.globalAlpha = i ? 0.5 : 1
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(padL + gw, y); ctx.stroke()
      ctx.globalAlpha = 1
      ctx.textAlign = 'right'; ctx.fillText(leftFmt(leftMax * i / 4), padL - 6, y + 3)
      if (series.some(s => s.axis === 'right')) { ctx.textAlign = 'left'; ctx.fillText(rightFmt(rightMax * i / 4), padL + gw + 6, y + 3) }
    }
    ctx.textAlign = 'left'; ctx.fillText(`-${Math.round(points / 60)}m`, padL, H - 3)
    ctx.textAlign = 'right'; ctx.fillText('now', padL + gw, H - 3)
  }

  for (const s of series) {
    const max = s.axis === 'right' ? rightMax : leftMax
    const d = s.data.slice(-points)
    if (d.length < 2) continue
    const x = i => padL + gw - (d.length - 1 - i) * gw / (points - 1)
    const y = v => padT + gh - (v / max) * gh
    ctx.beginPath()
    d.forEach((v, i) => i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v)))
    ctx.strokeStyle = s.color; ctx.lineWidth = 1.5; ctx.stroke()
    if (s.fill) {
      ctx.lineTo(x(d.length - 1), padT + gh); ctx.lineTo(x(0), padT + gh); ctx.closePath()
      ctx.globalAlpha = 0.15; ctx.fillStyle = s.color; ctx.fill(); ctx.globalAlpha = 1
    }
  }
}

function drawPieces (canvas, have, avail) {
  if (!canvas.clientWidth || !have.length) return
  const { ctx, w, h: H } = setupCanvas(canvas)
  const cw = w / have.length
  const half = H / 2 - 1
  const maxA = Math.max(1, ...avail)
  for (let i = 0; i < have.length; i++) {
    const x = Math.floor(i * cw); const ww = Math.max(1, Math.ceil(cw))
    ctx.fillStyle = '#2b3038'; ctx.fillRect(x, 0, ww, half)
    if (have[i] > 0) { ctx.globalAlpha = 0.25 + 0.75 * have[i]; ctx.fillStyle = css('--down'); ctx.fillRect(x, 0, ww, half); ctx.globalAlpha = 1 }
    const a = avail[i]
    ctx.fillStyle = a === 0 ? '#6a2a2a' : a === 1 ? '#a07020' : `rgba(63,191,111,${0.35 + 0.65 * a / maxA})`
    ctx.fillRect(x, half + 2, ww, half)
  }
}

// ---------- list ----------
const cards = new Map() // infoHash -> { el, refs }
const open = new Map() // infoHash -> current tab name
let last = null

function syncExpanded () { window.api.setExpanded([...open.keys()]) }

function makeCard (t) {
  const refs = {}
  refs.name = h('div', { class: 'name' })
  refs.badges = h('span')
  refs.fill = h('div', { class: 'fill' })
  refs.info = h('span', { class: 'info' })
  refs.spark = h('canvas')
  refs.diag = h('div', { class: 'diag' })
  refs.toggle = h('button', { class: 'secondary small', onclick: () => toggleStop(t.infoHash) })
  refs.detailsBtn = h('button', {
    class: 'secondary small',
    onclick: () => {
      if (open.has(t.infoHash)) open.delete(t.infoHash); else open.set(t.infoHash, 'overview')
      syncExpanded(); render()
    }
  }, 'Details')
  refs.details = h('div', { class: 'details hidden' })
  const el = h('div', { class: 'card' },
    h('div', { class: 'top' }, refs.name, refs.badges),
    h('div', { class: 'bar' }, refs.fill),
    h('div', { class: 'meta' }, refs.info, refs.spark,
      refs.detailsBtn, refs.toggle,
      h('button', { class: 'secondary small', onclick: () => window.api.openFolder(t.infoHash) }, 'Open folder'),
      h('button', { class: 'secondary small', title: 'Copy magnet link', onclick: async () => { navigator.clipboard.writeText(await window.api.copyMagnet(t.infoHash)) } }, 'Copy magnet'),
      h('button', {
        class: 'secondary small',
        title: 'Remove from list. Downloaded files stay on disk.',
        onclick: () => { open.delete(t.infoHash); syncExpanded(); window.api.remove(t.infoHash) }
      }, 'Remove')),
    refs.diag,
    refs.details)
  return { el, refs }
}

async function toggleStop (infoHash) {
  const t = last?.torrents.find(x => x.infoHash === infoHash)
  if (!t) return
  try { t.stopped ? await window.api.start(infoHash) : await window.api.stop(infoHash) } catch (e) { msg(cleanErr(e)) }
}

function stateLabel (t) {
  return { stopped: 'Stopped', starting: 'Starting', metadata: 'Getting metadata', verifying: 'Checking files', downloading: 'Downloading', seeding: 'Seeding', paused: 'Paused' }[t.state] || t.state
}

function updateCard (c, t) {
  const r = c.refs
  c.el.className = 'card ' + t.state
  r.name.textContent = t.name
  r.badges.replaceChildren(...[
    h('span', { class: 'badge ' + t.state }, stateLabel(t)),
    t.private && h('span', { class: 'badge private', style: 'margin-left:4px', title: 'Private torrent: DHT and PEX disabled' }, 'Private')
  ].filter(Boolean))
  r.fill.style.width = pct(t.progress || 0)
  r.toggle.textContent = t.stopped ? 'Start' : 'Stop'
  r.detailsBtn.textContent = open.has(t.infoHash) ? 'Hide details' : 'Details'

  if (t.state === 'stopped' || t.state === 'starting') {
    r.info.textContent = `${stateLabel(t)} · ${pct(t.progress || 0)}${t.length ? ' of ' + bytes(t.length) : ''}`
  } else if (t.state === 'verifying') {
    r.info.textContent = `Checking existing files on disk before connecting${t.length ? ' (' + bytes(t.length) + ')' : ''}… large torrents can take several minutes`
  } else if (t.state === 'metadata') {
    r.info.textContent = `Fetching metadata from peers… ${t.peers} connected`
  } else {
    r.info.textContent = [
      `${pct(t.progress)} of ${bytes(t.length)}`,
      `↓ ${speed(t.downloadSpeed)}`,
      `↑ ${speed(t.uploadSpeed)}`,
      `${t.peers} peers (${t.seeds} seeds)`,
      `ratio ${t.ratio.toFixed(2)}`,
      t.state === 'downloading' ? eta(t.timeRemaining) : ''
    ].filter(Boolean).join(' · ')
  }
  r.spark.classList.toggle('hidden', !t.spark)
  if (t.spark) drawGraph(r.spark, [{ data: t.spark, color: css('--down'), fill: true }], { axes: false, points: 60 })

  r.diag.replaceChildren(...(t.diagnosis || []).map(d => h('div', {}, d)))

  const tab = open.get(t.infoHash)
  r.details.classList.toggle('hidden', !tab)
  if (tab) renderDetails(r.details, t, tab)
}

// ---------- details ----------
const TABS = [['overview', 'Overview'], ['trackers', 'Trackers'], ['peers', 'Peers'], ['files', 'Files'], ['log', 'Log']]

function renderDetails (box, t, tab) {
  const d = t.detail
  const tabs = h('div', { class: 'tabs' }, TABS.map(([k, l]) =>
    h('button', { class: k === tab ? 'on' : '', onclick: () => { open.set(t.infoHash, k); render() } }, l)))
  // Don't rebuild while the user is typing in this panel, or their text/cursor would be lost.
  const active = document.activeElement
  if (active && box.contains(active) && active.matches('textarea, input[type=text]')) return
  if (!d) { box.replaceChildren(tabs,h('div', { class: 'dim' }, t.stopped ? 'Torrent is stopped. Start it to see live stats.' : 'Waiting for stats…')); return }

  // Keep the scroll position of tables across refreshes.
  const prevScroll = box.querySelector('.scroll')?.scrollTop || 0
  const body = ({ overview, trackers, peers, files, log })[tab](t, d)
  box.replaceChildren(tabs, body)
  const sc = box.querySelector('.scroll'); if (sc) sc.scrollTop = prevScroll
  for (const fn of body.__draw || []) fn() // canvases need to be in the DOM to have a size
}

function kv (pairs) {
  return h('div', { class: 'kv' }, pairs.filter(Boolean).map(([k, v, cls]) => h('div', {}, h('span', {}, k + ': '), h('b', { class: cls || '' }, v))))
}

function overview (t, d) {
  const graph = h('canvas', { class: 'graph' })
  const pieces = h('canvas', { class: 'pieces' })
  const src = Object.entries(d.peersBySource).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'
  const disc = Object.entries(d.discovered).filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') || 'none yet'
  const chokingUs = d.wires.filter(w => w.peerChoking).length
  const okTr = d.trackers.filter(x => x.status === 'ok')
  const seedsTr = okTr.length ? Math.max(...okTr.map(x => x.seeders ?? 0)) : null
  const leechTr = okTr.length ? Math.max(...okTr.map(x => x.leechers ?? 0)) : null

  const strategy = h('select', { onchange: e => window.api.setStrategy(t.infoHash, e.target.value) },
    h('option', { value: 'rarest', selected: d.strategy === 'rarest' }, 'Rarest first'),
    h('option', { value: 'sequential', selected: d.strategy === 'sequential' }, 'Sequential'))

  const el = h('div', {},
    h('div', { class: 'legend' },
      h('span', {}, h('i', { style: `background:${css('--down')}` }), 'Download'),
      h('span', {}, h('i', { style: `background:${css('--up')}` }), 'Upload'),
      h('span', {}, h('i', { style: `background:${css('--peers')}` }), 'Peers (right axis)')),
    graph,
    d.pieces ? h('div', { class: 'legend', style: 'margin-top:8px' },
      h('span', {}, 'Pieces — top: what you have · bottom: how many connected peers have it (',
        h('span', { style: 'color:#e07070' }, 'red = nobody'), ', ', h('span', { class: 'warn' }, 'amber = one peer'), ', ', h('span', { class: 'ok' }, 'green = more'), ')')) : null,
    d.pieces ? pieces : h('div', { class: 'dim', style: 'margin-top:8px' }, 'No piece map until metadata arrives.'),
    kv([
      ['Downloaded', `${bytes(t.downloaded)} / ${bytes(t.length)}`],
      ['Uploaded', bytes(t.uploaded)],
      ['Ratio', t.ratio.toFixed(3)],
      ['Pieces', d.pieces ? `${d.pieces} × ${bytes(d.pieceLength)}` : '–'],
      ['Connected', `${t.peers} (${t.seeds} seeds)`],
      ['Choking you', `${chokingUs} of ${d.wires.length}`, chokingUs && chokingUs === d.wires.length ? 'warn' : ''],
      ['Connecting / queued', `${d.connecting} / ${d.queued}`],
      ['Tracker swarm', seedsTr == null ? 'no answer' : `${seedsTr} seeders, ${leechTr} leechers`, seedsTr === 0 ? 'warn' : ''],
      ['Trackers OK', `${okTr.length} of ${d.trackers.length}`, d.trackers.length && !okTr.length ? 'err' : ''],
      ['DHT announces', t.private ? 'disabled (private)' : `${d.dhtAnnounces} (last ${ago(d.lastDhtAnnounce)})`],
      ['Known peers by source', src],
      ['Peers discovered (total)', disc],
      ['Incoming connections', String(d.discovered.incoming || 0), (d.discovered.incoming || 0) === 0 ? 'dim' : ''],
      ['Failed pieces', String(d.failedPieces), d.failedPieces ? 'warn' : '']
    ]),
    h('div', { class: 'row' }, h('span', { class: 'dim' }, 'Piece order:'), strategy,
      h('span', { class: 'dim', style: 'margin-left:12px; word-break:break-all' }, 'Saving to ', t.path)))
  el.__draw = [
    () => drawGraph(graph, [
      { data: d.hist.down, color: css('--down'), fill: true },
      { data: d.hist.up, color: css('--up'), fill: true },
      { data: d.hist.peers, color: css('--peers'), axis: 'right' }
    ]),
    () => drawPieces(pieces, d.have, d.avail)
  ]
  return el
}

const trackerDrafts = new Map() // infoHash -> text being typed in "Add trackers"

function trackerForm (t) {
  const status = h('span', { class: 'dim' })
  const box = h('textarea', {
    rows: 4,
    spellcheck: false,
    placeholder: 'Paste tracker URLs, one per line (udp://, http(s)://, wss://). Public lists like this work as-is.',
    value: trackerDrafts.get(t.infoHash) || '',
    oninput: e => trackerDrafts.set(t.infoHash, e.target.value)
  })
  const btn = h('button', {
    class: 'small',
    onclick: async () => {
      status.textContent = 'Adding… (torrent restarts briefly)'
      try {
        const r = await window.api.addTrackers(t.infoHash, box.value)
        trackerDrafts.delete(t.infoHash)
        box.value = ''
        box.blur() // let the panel refresh again
        msg(`Added ${r.added} tracker${r.added === 1 ? '' : 's'}` +
          (r.skipped ? `, ${r.skipped} already present` : '') +
          (r.bad.length ? `, ignored ${r.bad.length} invalid: ${r.bad.slice(0, 3).join(', ')}` : ''))
      } catch (e) { msg(cleanErr(e)) }
    }
  }, 'Add trackers')
  return h('div', { style: 'margin-top:10px' }, box, h('div', { class: 'row', style: 'margin-top:6px' }, btn, status))
}

function trackers (t, d) {
  const form = t.private
    ? h('div', { class: 'dim', style: 'margin-top:10px' }, 'Private torrent: only its own tracker may be used, so adding public trackers is disabled by the torrent.')
    : trackerForm(t)
  if (!d.trackers.length) {
    return h('div', {}, h('div', { class: 'dim' }, t.private ? 'No trackers — a private torrent cannot find peers without one.' : 'No trackers. Peers come from DHT/PEX only. Add some below.'), form)
  }
  return h('div', {}, h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Tracker'), h('th', {}, 'Status'), h('th', { class: 'num' }, 'Seeders'), h('th', { class: 'num' }, 'Leechers'), h('th', { class: 'num' }, 'Peers given'), h('th', {}, 'Last OK'), h('th', {}, 'Last error'), h('th', {}, ''))),
    h('tbody', {}, d.trackers.map(x => h('tr', {},
      h('td', { style: 'word-break:break-all' }, x.url, x.added ? h('span', { class: 'dim' }, ' (added)') : null),
      h('td', { class: x.status === 'ok' ? 'ok' : x.status === 'error' ? 'err' : 'dim' }, x.status),
      h('td', { class: 'num' }, x.seeders ?? '–'),
      h('td', { class: 'num' }, x.leechers ?? '–'),
      h('td', { class: 'num' }, x.peers),
      h('td', {}, ago(x.lastOk)),
      h('td', { class: 'err' }, x.error ? `${x.error} (${ago(x.lastError)})` : ''),
      h('td', {}, x.added
        ? h('button', { class: 'secondary small', title: 'Remove this tracker (torrent restarts briefly)', onclick: () => window.api.removeTracker(t.infoHash, x.url).catch(e => msg(cleanErr(e))) }, 'Remove')
        : null)))))), form)
}

function peers (t, d) {
  if (!d.wires.length) return h('div', { class: 'dim' }, 'Not connected to any peers.')
  const rows = [...d.wires].sort((a, b) => (b.down + b.up) - (a.down + a.up))
  const flags = w => [
    w.peerChoking ? 'choking you' : 'unchoked you',
    w.amChoking ? '' : 'you upload',
    w.peerInterested ? 'wants yours' : '',
    w.encrypted ? 'encrypted' : ''
  ].filter(Boolean).join(', ')
  return h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Address'), h('th', {}, 'Client'), h('th', {}, 'Type'), h('th', {}, 'Has'), h('th', { class: 'num' }, '↓ Speed'), h('th', { class: 'num' }, '↑ Speed'), h('th', { class: 'num' }, '↓ Total'), h('th', { class: 'num' }, '↑ Total'), h('th', { class: 'num' }, 'Reqs'), h('th', {}, 'State'))),
    h('tbody', {}, rows.map(w => h('tr', {},
      h('td', {}, w.addr),
      h('td', {}, w.client || h('span', { class: 'dim' }, '?')),
      h('td', { class: 'dim' }, w.type),
      h('td', {}, h('span', { class: 'mini' }, h('div', { style: `width:${pct(w.progress)}` })), pct(w.progress)),
      h('td', { class: 'num' }, speed(w.down)),
      h('td', { class: 'num' }, speed(w.up)),
      h('td', { class: 'num' }, bytes(w.downloaded)),
      h('td', { class: 'num' }, bytes(w.uploaded)),
      h('td', { class: 'num' }, w.requests),
      h('td', { class: w.peerChoking ? 'dim' : 'ok' }, flags(w)))))))
}

function files (t, d) {
  if (!d.files.length) return h('div', { class: 'dim' }, 'File list appears once metadata arrives.')
  return h('div', { class: 'scroll' }, h('table', {},
    h('thead', {}, h('tr', {}, h('th', {}, 'Get'), h('th', {}, 'File'), h('th', { class: 'num' }, 'Size'), h('th', {}, 'Progress'))),
    h('tbody', {}, d.files.map(f => h('tr', {},
      h('td', {}, h('input', { type: 'checkbox', checked: f.selected, onchange: e => window.api.selectFile(t.infoHash, f.i, e.target.checked) })),
      h('td', { style: 'word-break:break-all', class: f.selected ? '' : 'dim' }, f.name),
      h('td', { class: 'num' }, bytes(f.length)),
      h('td', {}, h('span', { class: 'mini' }, h('div', { style: `width:${pct(f.progress)}` })), pct(f.progress)))))))
}

function log (t, d) {
  const entries = [...d.log].reverse()
  if (!entries.length) return h('div', { class: 'dim' }, 'No events yet.')
  return h('div', { class: 'scroll log' }, entries.map(e =>
    h('div', { class: e.level === 'error' ? 'err' : e.level === 'warn' ? 'warn' : e.level === 'debug' ? 'dim' : '' }, `${time(e.t)}  ${e.msg}`)))
}

// ---------- main render ----------
function render () {
  if (!last) return
  const g = last.global
  $('gDown').textContent = speed(g.down)
  $('gUp').textContent = speed(g.up)
  $('gPeers').textContent = g.peers
  $('gPort').textContent = g.port ? `${g.port}${g.utp ? ' TCP+uTP' : ' TCP'}` : '–'
  $('gDht').textContent = g.dhtEnabled ? `${g.dhtNodes ?? 0} nodes` : 'off'
  drawGraph($('gGraph'), [
    { data: g.hist.down, color: css('--down'), fill: true },
    { data: g.hist.up, color: css('--up'), fill: true }
  ], { axes: false })

  const list = $('list')
  const seen = new Set()
  last.torrents.forEach((t, i) => {
    seen.add(t.infoHash)
    let c = cards.get(t.infoHash)
    if (!c) { c = makeCard(t); cards.set(t.infoHash, c) }
    if (list.children[i] !== c.el) list.insertBefore(c.el, list.children[i] || null)
    updateCard(c, t)
  })
  for (const [k, c] of cards) if (!seen.has(k)) { c.el.remove(); cards.delete(k) }
  $('empty').classList.toggle('hidden', last.torrents.length > 0)
  $('empty').textContent = 'Paste a magnet link or .torrent path above, or drop a .torrent file onto that box.'
}

window.api.onUpdate(data => { last = data; render() })
window.addEventListener('resize', render)
loadSettings()
