<p id="downloads" align="center">
	<img src="Browser Extension/Resources/icon128.png" height="96px"/>
	<h2 align="center">XDM for Safari</h2>
</p>

<p align="center">
	<strong>X</strong>treme <strong>D</strong>ownload <strong>M</strong>anager (XDM) Safari Web Extension for <strong>XDM 9.0.9+</strong> (Manifest V3).
</p>

### Features
- **Native XDM 9 integration**: Connects to XDM (`http://127.0.0.1:8597`) over JSON with persistent `/poll` long-polling and automatic disconnect/reconnect handling.
- **Seamless download interception**: Catches direct file clicks, redirected/script-triggered downloads (`declarativeNetRequest` with loop protection), and `magnet:?` torrent links before Safari starts downloading — staying on the current page with a brief non-blocking toast and passing Safari session cookies and referer to XDM.
- **Streaming video & subtitle capture**: Detects MP4/WebM videos, HLS playlists (including single-use playlist text capture), and `<track>` subtitles, with per-tab toolbar badges and WebCodecs keyframe previews.
- **Per-site pause**: Toggle **Auto-capture on `<site>`** directly from the toolbar popup to pause automatic interception on specific websites while keeping manual right-click actions available.
- **Bulk Download Picker**: Grab all or selected links on a page (`Alt+Shift+D`, popup button, or right-click menu) and send cookie-grouped batches to `/batch`.
- **Context menus & quick launch**: Right-click **Download with XDM** (supports `http(s)` and `magnet:?`), **Download Image with XDM**, **Download all with XDM…**, **Download selected links with XDM…**, plus one-click **Launch XDM** (`xdm-app://launch`) when XDM is not running.

### Shortcuts & Controls
| Action | Control |
| --- | --- |
| Bypass XDM and download natively in Safari | Hold **Option** while clicking a link |
| Toggle browser monitoring | `Command + Shift + E` |
| Open Bulk Download Picker | `Alt + Shift + D` |
| Pause automatic capture on current site | Toolbar popup → **Auto-capture on `<site>`** |

### Requirements
- **XDM 9.0.9 or newer** installed and running on macOS.
- **macOS 13+** (Universal: Apple Silicon & Intel) and **Safari 18+**.

### Download & Install
Download the latest signed universal release from [GitHub Releases](https://github.com/jayluxferro/xdm-safari/releases):
- **`.dmg`**: Open the disk image and drag **XDM for Safari.app** into `/Applications`.
- **`.pkg`**: Run the macOS installer package to install directly into `/Applications`.
- **`.zip`**: Unzip and move **XDM for Safari.app** into `/Applications`.

After installing:
1. Launch **XDM for Safari** once to register the extension with Safari.
2. Open **Safari → Settings → Extensions**, enable **XDM**, and grant **Always Allow on Every Website** (required so the extension can monitor downloads/media and communicate with the local XDM app on `127.0.0.1:8597`).

### Building from Source
1. Clone this repository and open `XDM Safari Extension.xcodeproj` in Xcode, or build from the command line with `./build.sh`.
2. `./build.sh` archives a universal (`arm64` + `x86_64`) Release build, signs the app and embedded Safari Web Extension with Developer ID certificates (Hardened Runtime + timestamp), and writes release artifacts to `dist/`:

```bash
./build.sh                            # Signed universal .app, .zip, .dmg, .pkg + SHA256SUMS.txt
./build.sh --formats dmg,pkg          # Signed .dmg and .pkg only
./build.sh --notarize <profile>       # Signed + notarized + stapled via notarytool
./build.sh --unsigned --arch arm64    # Local unsigned arm64 build
```

Run `./build.sh --help` for all options (`--app-identity`, `--installer-identity`, `--out`, etc.). If testing an unsigned build locally, enable **Develop → Allow Unsigned Extensions** in Safari.

### Acknowledgement
<a href="https://github.com/subhra74/xdm" target="_blank">https://github.com/subhra74/xdm</a>
