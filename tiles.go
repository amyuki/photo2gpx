package main

// Map tiles are fetched by the Go side instead of the WebView: the tile
// servers (OpenStreetMap in particular) require an identifying User-Agent and
// reject requests coming from an embedded browser origin, and API keys for
// satellite imagery stay out of the web page. Tiles are cached on disk so
// repeated views and video renders do not download them again.

import (
	"errors"
	"fmt"
	"io"
	"math/rand"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"
)

const userAgent = "Photo2GPX/1.0 (desktop photo-to-GPX tool)"

type tileSource struct {
	name   string // cache folder
	url    func(z, x, y int) string
	ext    string
	maxAge time.Duration
	maxZ   int
	sema   chan struct{} // limits parallel connections per server
	header map[string]string
}

var tileSources = map[string]*tileSource{
	"osm": {
		name: "osm", ext: ".png", maxAge: 14 * 24 * time.Hour, maxZ: 19, sema: make(chan struct{}, 2),
		url: func(z, x, y int) string { return fmt.Sprintf("https://tile.openstreetmap.org/%d/%d/%d.png", z, x, y) },
	},
	"topo": {
		name: "topo", ext: ".png", maxAge: 14 * 24 * time.Hour, maxZ: 17, sema: make(chan struct{}, 4),
		url: func(z, x, y int) string {
			return fmt.Sprintf("https://%c.tile.opentopomap.org/%d/%d/%d.png", "abc"[rand.Intn(3)], z, x, y)
		},
	},
	// Terrain elevation (Terrarium encoding) from the public AWS Terrain Tiles
	// dataset: used for the 3D video and for altitudes when the route has none.
	"dem": {
		name: "dem", ext: ".png", maxAge: 60 * 24 * time.Hour, maxZ: 15, sema: make(chan struct{}, 6),
		url: func(z, x, y int) string {
			return fmt.Sprintf("https://s3.amazonaws.com/elevation-tiles-prod/terrarium/%d/%d/%d.png", z, x, y)
		},
	},
}

type tileHandler struct {
	client *http.Client
	dir    string
	sat    func() *tileSource // the satellite source configured by the user, or nil
}

func newTileHandler(sat func() *tileSource) *tileHandler {
	dir := ""
	if c, err := os.UserCacheDir(); err == nil {
		dir = filepath.Join(c, "Photo2GPX", "tiles")
	}
	return &tileHandler{client: &http.Client{Timeout: 25 * time.Second}, dir: dir, sat: sat}
}

func (h *tileHandler) source(name string) *tileSource {
	if name == "sat" {
		if h.sat == nil {
			return nil
		}
		return h.sat()
	}
	return tileSources[name]
}

var errNoSource = errors.New("unknown tile source")

// get returns one tile, from the disk cache when it is fresh enough.
func (h *tileHandler) get(name string, z, x, y int) ([]byte, error) {
	src := h.source(name)
	if src == nil {
		return nil, errNoSource
	}
	if z < 0 || z > 22 || x < 0 || y < 0 || x >= 1<<z || y >= 1<<z {
		return nil, errNoSource
	}
	var cachePath string
	if h.dir != "" {
		cachePath = filepath.Join(h.dir, src.name, strconv.Itoa(z), strconv.Itoa(x), strconv.Itoa(y)+src.ext)
		if st, err := os.Stat(cachePath); err == nil && time.Since(st.ModTime()) < src.maxAge {
			if b, err := os.ReadFile(cachePath); err == nil {
				return b, nil
			}
		}
	}
	var b []byte
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		if attempt > 0 {
			time.Sleep(time.Duration(attempt) * 700 * time.Millisecond)
		}
		src.sema <- struct{}{}
		b, err = h.fetch(src, src.url(z, x, y))
		<-src.sema
		if err == nil || !retryable(err) {
			break
		}
	}
	if err != nil {
		// fall back to a stale cached copy if there is one
		if cachePath != "" {
			if old, e := os.ReadFile(cachePath); e == nil {
				return old, nil
			}
		}
		logTileError(name, err)
		return nil, err
	}
	if cachePath != "" && src.maxAge > 0 {
		if os.MkdirAll(filepath.Dir(cachePath), 0o755) == nil {
			tmp := cachePath + ".tmp" + strconv.Itoa(rand.Int())
			if os.WriteFile(tmp, b, 0o644) == nil {
				_ = os.Rename(tmp, cachePath)
			}
		}
	}
	return b, nil
}

// ServeHTTP handles /tiles/{source}/{z}/{x}/{y}
func (h *tileHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if len(parts) != 5 || parts[0] != "tiles" {
		http.NotFound(w, r)
		return
	}
	z, e1 := strconv.Atoi(parts[2])
	x, e2 := strconv.Atoi(parts[3])
	y, e3 := strconv.Atoi(strings.TrimSuffix(parts[4], filepath.Ext(parts[4])))
	if e1 != nil || e2 != nil || e3 != nil {
		http.NotFound(w, r)
		return
	}
	b, err := h.get(parts[1], z, x, y)
	if err != nil {
		if err == errNoSource {
			http.NotFound(w, r)
		} else {
			http.Error(w, err.Error(), http.StatusBadGateway)
		}
		return
	}
	writeTile(w, b)
}

// retryable reports whether a failed download is worth trying again: network
// problems, "too many requests" and server errors, but not a bad key or a
// missing tile.
func retryable(err error) bool {
	var se *httpStatusError
	if errors.As(err, &se) {
		return se.code == http.StatusTooManyRequests || se.code >= 500
	}
	return true
}

// httpStatusError is a tile server answer other than 200 OK.
type httpStatusError struct {
	code   int
	status string
}

func (e *httpStatusError) Error() string { return "tile server returned " + e.status }

func (h *tileHandler) fetch(src *tileSource, url string) ([]byte, error) {
	req, err := http.NewRequest("GET", url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", userAgent)
	for k, v := range src.header {
		req.Header.Set(k, v)
	}
	resp, err := h.client.Do(req)
	if err != nil {
		return nil, redactErr(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, &httpStatusError{resp.StatusCode, resp.Status}
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return nil, redactErr(err)
	}
	if ct := http.DetectContentType(b); !strings.HasPrefix(ct, "image/") {
		return nil, fmt.Errorf("tile server did not return an image (%s)", resp.Header.Get("Content-Type"))
	}
	return b, nil
}

// redactErr removes the request URL (which may contain an API key) from
// network errors before they are logged or shown.
func redactErr(err error) error {
	var ue interface{ Unwrap() error }
	if errors.As(err, &ue) {
		if inner := ue.Unwrap(); inner != nil {
			return inner
		}
	}
	return err
}

func writeTile(w http.ResponseWriter, b []byte) {
	ct := http.DetectContentType(b)
	w.Header().Set("Content-Type", ct)
	w.Header().Set("Cache-Control", "max-age=86400")
	_, _ = w.Write(b)
}

var (
	tileErrMu   sync.Mutex
	tileErrLast = map[string]time.Time{}
)

// logTileError logs tile download problems at most once a minute per server.
func logTileError(source string, err error) {
	tileErrMu.Lock()
	defer tileErrMu.Unlock()
	if time.Since(tileErrLast[source]) < time.Minute {
		return
	}
	tileErrLast[source] = time.Now()
	logger.Warn("map tiles unavailable", "source", source, "err", err.Error())
}
