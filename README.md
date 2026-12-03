# Torrent

A small desktop BitTorrent client for Windows, built on [WebTorrent](https://github.com/webtorrent/webtorrent) and Electron, with a focus on showing *why* a download is fast or slow.

## Features

- Add magnet links or `.torrent` files (paste, pick, or drag and drop)
- Per-torrent details: speed/peer graph, piece map with swarm availability, trackers, peers, files, log
- Plain-language diagnostics (port not reachable, every peer choking you, trackers not answering, DHT blocked, ...)
- Per-file selection, rarest-first or sequential download, extra trackers
- Options: fixed ports, connection limit, speed limits, DHT / PEX / LSD / uTP / UPnP / NAT-PMP, encryption, blocklist
- Fast restarts: verified pieces are saved, so a restart doesn't re-hash the whole torrent
- Peers that send data failing verification are banned

The download engine runs in its own process (Electron utility process), so the window stays responsive however busy downloads get.

## WebTorrent patches

Stock WebTorrent struggles with very large torrents and big swarms. `scripts/patch-webtorrent.mjs` applies a set of fixes to it after `npm install` and before every build, and fails loudly if WebTorrent's code has changed so a patch can't silently stop applying. Each patch is explained in the script. In short:

1. Deeper per-peer request pipeline (high-latency peers were capped at a few KB/s)
2. Connection attempts get their own limit instead of eating connection slots
3. Peers aren't dropped after 5 s of choking (seeds rotate slower than that)
4. Unreachable addresses are dropped instead of being retried forever
5. Piece picking no longer rescans every piece per failed pick (multi-second freezes)
6. Piece availability is updated per peer instead of fully recounted on every new peer
7. Peers that send bad data are banned
8. Piece search skips pieces already downloaded

## Build and run

Requires Node.js. Windows x64:

```
npm install
npm run build
```

The app is written to `dist\Torrent-win32-x64\Torrent.exe` (`Torrent.bat` starts it). `npm start` runs it in development mode.

Settings and the torrent list are stored in `%APPDATA%\torrent`.

For good speeds, set a fixed port in Options and forward it (TCP and UDP) on your router, or enable UPnP.
