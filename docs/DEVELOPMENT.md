# Development

## Requirements

- [Go](https://go.dev/dl/), version in `go.mod`.
- Windows builds need nothing else and can be cross-compiled from any system.
- macOS builds need the Xcode command line tools (cgo).
- Running the desktop app or the full test suite on Linux needs WebKitGTK: `sudo apt install libgtk-3-dev libwebkit2gtk-4.1-dev`, and the build tag `webkit2_41`.

The frontend is plain HTML / CSS / JavaScript in `frontend/dist` (no build step, no Node.js).

## Project layout

| Path | Contents |
|---|---|
| `main.go` | Wails application setup |
| `app.go` | State, file loading, track computation, save dialog; bound to the UI |
| `core/` | EXIF reader, GPX/KML reader, route matching (HMM / Viterbi), GPX writer — no UI code |
| `menu.go` | Menus, version, author, donation link (`DonateURL`) |
| `config.go` | User settings (`config.json`) |
| `update.go` | Update check and self-update from GitHub Releases |
| `logging.go` | Local application log and the "Copy diagnostic info" text |
| `tiles.go` | Map, satellite and terrain tiles downloaded and cached by the Go side (`/tiles/{topo,osm,sat,dem}/z/x/y`) |
| `imagery.go` | Satellite imagery services and the user's API key (Settings → Satellite imagery) |
| `dem.go` | Ground elevation from the Terrarium terrain tiles |
| `video.go` | Data for the 3D video and writing the MP4 file |
| `frontend/dist/` | UI: `index.html`, `app.js`, `style.css`, `i18n.js` (translations), `video.js` (3D video), Leaflet |
| `frontend/dist/vendor/` | MapLibre GL JS and mp4-muxer, loaded only when the 3D video dialog opens |
| `build/` | Icons and macOS `Info.plist` template |
| `devserver.go` | Browser preview of the UI (build tag `dev`) |

## Run

```
# browser preview of the UI, backed by the real Go code (no native dialogs or menus)
go run -tags dev .
# then open http://127.0.0.1:34115

# desktop app on Linux
go run -tags desktop,production,webkit2_41 .
```

## Build

```
# Windows
CGO_ENABLED=0 GOOS=windows GOARCH=amd64 go build -trimpath -tags desktop,production -ldflags "-H windowsgui -s -w" -o build/Photo2GPX.exe .

# macOS
CGO_LDFLAGS="-framework UniformTypeIdentifiers" go build -trimpath -tags desktop,production -o build/Photo2GPX .
```

Local builds use the version and repository set in `menu.go`. Release builds override them with `-ldflags "-X main.AppVersion=… -X main.GitHubRepo=…"` (see [RELEASING.md](RELEASING.md)).

`rsrc_windows_amd64.syso` holds the Windows icon and manifest so that a plain `go build` gets them. Regenerate it after changing the icon:

```
go run github.com/tc-hib/go-winres@v0.3.3 simply --icon build/icon.png --manifest gui --out rsrc
rm rsrc_windows_386.syso
```

## Test

```
go test ./core                       # algorithms, any system
go test -tags webkit2_41 ./...       # everything, on Linux
```

`core/testdata/` is not in the repository (it contains personal GPS data). Tests that need it are skipped when it is missing.

## 3D video

`frontend/dist/video.js` renders the video in the web view, frame by frame: MapLibre GL draws the imagery on the terrain (Terrarium tiles from the AWS Terrain Tiles dataset) at 540×960 CSS px with pixel ratio 2, the overlays (title, stats, profile, start / finish pins, photo cards) are drawn on a 1080×1920 2D canvas, WebCodecs encodes H.264 and mp4-muxer writes the MP4. The software encoder is preferred: hardware encoders (Windows Media Foundation in particular) ignored the requested bitrate in testing and produced blocky video (keyframes of ~36 KB at 1080×1920). The chosen encoder and the resulting bitrate are written to the log. The finished file is sent to Go in base64 chunks (`VideoWrite`, `VideoFinish`).

Each frame waits for MapLibre's `idle` event and then checks the picture itself (a 54×96 sample of the map canvas): MapLibre computes which imagery tiles a view needs only when its sources are marked dirty, and the terrain under the camera can change after that, so `idle` can come while part of the view has no terrain or imagery (seen on a fast GPU, never with the slow software renderer). When the sample shows gaps, `video.js` sets the internal `map._sourcesDirty` flag and repaints, which fills them; the log records how many frames needed this.

API keys never reach the web page: the page asks for `/tiles/sat/…` and `tiles.go` adds the key. Google Maps is not offered as an imagery service because its terms forbid using its imagery for 3D terrain and derived content.

To update the vendored libraries, replace the files in `frontend/dist/vendor/` with the UMD builds from npm (`maplibre-gl/dist/maplibre-gl.js` and `.css`, `mp4-muxer/build/mp4-muxer.js`) and update `vendor/README.txt`. MapLibre 6 is ESM-only; stay on 5.x or load it as a module.

## Logging

The app writes a log to `<config dir>/Photo2GPX/logs/photo2gpx.log` (rotated at 1 MB). Use `logger.Info/Warn/Error` from `logging.go`. Never log GPS coordinates; paths are written with the home folder replaced by `~`.

## Translations

UI strings are in `frontend/dist/i18n.js`. Menu, window title and native dialog strings are in `menuStrings` (`menu.go`) and `goStrings` (`app.go`). All four languages must have the same keys.
