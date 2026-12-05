package main

// Satellite imagery for the 3D video and the map preview. Photo2GPX ships no
// API key: users who want satellite imagery enter their own key for one of
// the supported services (or a custom XYZ tile URL) in Settings → Satellite
// imagery. Without it, the OpenTopoMap topographic map is used instead.
// Google Maps is deliberately not offered: its terms forbid building 3D or
// terrain models and creating content from its imagery.

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	_ "image/png"
	"math"
	"net/url"
	"strings"
	"time"

	_ "golang.org/x/image/webp"
)

// Imagery is the user's satellite imagery setting (stored in config.json).
type Imagery struct {
	Provider    string `json:"provider"`              // "" (none), maptiler, mapbox, esri, azure, custom
	Key         string `json:"key,omitempty"`         // API key / access token
	URL         string `json:"url,omitempty"`         // custom XYZ template with {z} {x} {y}
	Attribution string `json:"attribution,omitempty"` // custom only
	TileSize    int    `json:"tileSize,omitempty"`    // detected by the last successful test
}

type provider struct {
	id          string
	tmpl        string // {z} {x} {y} {key}
	header      string // header carrying the key instead of the URL
	attribution string
	maxZ        int
	signup      string // where to get a key
}

var providers = []provider{
	{id: "maptiler", tmpl: "https://api.maptiler.com/tiles/satellite-v2/{z}/{x}/{y}.jpg?key={key}",
		attribution: "© MapTiler © OpenStreetMap contributors", maxZ: 20,
		signup: "https://cloud.maptiler.com/account/keys/"},
	{id: "mapbox", tmpl: "https://api.mapbox.com/v4/mapbox.satellite/{z}/{x}/{y}@2x.jpg90?access_token={key}",
		attribution: "© Mapbox © OpenStreetMap © Maxar", maxZ: 19,
		signup: "https://account.mapbox.com/access-tokens/"},
	{id: "esri", tmpl: "https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token={key}",
		attribution: "Esri, Maxar, Earthstar Geographics", maxZ: 19,
		signup: "https://location.arcgis.com/sign-up/"},
	{id: "azure", tmpl: "https://atlas.microsoft.com/map/tile?api-version=2024-04-01&tilesetId=microsoft.imagery&zoom={z}&x={x}&y={y}&tileSize=256",
		header: "subscription-key", attribution: "© Microsoft, Earthstar Geographics", maxZ: 19,
		signup: "https://learn.microsoft.com/azure/azure-maps/quick-demo-map-app"},
}

func providerByID(id string) *provider {
	for i := range providers {
		if providers[i].id == id {
			return &providers[i]
		}
	}
	return nil
}

var (
	errImgNoKey = errors.New("noKey")
	errImgURL   = errors.New("badURL")
)

// normalize trims the fields and checks that the setting is usable.
func (im Imagery) normalize() (Imagery, error) {
	im.Provider = strings.TrimSpace(im.Provider)
	im.Key = strings.TrimSpace(im.Key)
	im.URL = strings.TrimSpace(im.URL)
	im.Attribution = strings.TrimSpace(im.Attribution)
	switch im.Provider {
	case "":
		return Imagery{}, nil
	case "custom":
		im.Key = ""
		u, err := url.Parse(strings.NewReplacer("{z}", "0", "{x}", "0", "{y}", "0", "{-y}", "0").Replace(im.URL))
		if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" ||
			!strings.Contains(im.URL, "{z}") || !strings.Contains(im.URL, "{x}") ||
			!(strings.Contains(im.URL, "{y}") || strings.Contains(im.URL, "{-y}")) {
			return im, errImgURL
		}
	default:
		if providerByID(im.Provider) == nil {
			return Imagery{}, nil
		}
		im.URL, im.Attribution = "", ""
		if im.Key == "" {
			return im, errImgNoKey
		}
	}
	return im, nil
}

// cacheName separates cached tiles per service (and per custom URL).
func (im Imagery) cacheName() string {
	h := sha256.Sum256([]byte(im.Provider + "\n" + im.URL))
	return "sat-" + im.Provider + "-" + hex.EncodeToString(h[:4])
}

func (im Imagery) attribution() string {
	if im.Provider == "custom" {
		return im.Attribution
	}
	if p := providerByID(im.Provider); p != nil {
		return p.attribution
	}
	return ""
}

// source builds the tile source for a usable setting, or nil.
func (im Imagery) source() *tileSource {
	im, err := im.normalize()
	if err != nil || im.Provider == "" {
		return nil
	}
	src := &tileSource{name: im.cacheName(), ext: ".img", maxAge: 12 * time.Hour, maxZ: 19, sema: make(chan struct{}, 6)}
	tmpl, key := im.URL, im.Key
	if p := providerByID(im.Provider); p != nil {
		tmpl, src.maxZ = p.tmpl, p.maxZ
		if p.header != "" {
			src.header = map[string]string{p.header: key}
		}
	}
	src.url = func(z, x, y int) string {
		return strings.NewReplacer(
			"{z}", fmt.Sprint(z), "{x}", fmt.Sprint(x), "{y}", fmt.Sprint(y),
			"{-y}", fmt.Sprint((1<<z)-1-y), "{key}", url.QueryEscape(key),
		).Replace(tmpl)
	}
	return src
}

// ---- bindings --------------------------------------------------------------------

// ImageryProvider describes one choice of the settings dialog.
type ImageryProvider struct {
	ID          string `json:"id"`
	Signup      string `json:"signup"`
	Attribution string `json:"attribution"`
}

// ImagerySettings is sent to the settings dialog.
type ImagerySettings struct {
	Current   Imagery           `json:"current"`
	Providers []ImageryProvider `json:"providers"`
}

// GetImagery returns the satellite imagery setting and the services offered.
func (a *App) GetImagery() ImagerySettings {
	a.mu.Lock()
	cur := a.cfg.Imagery
	a.mu.Unlock()
	s := ImagerySettings{Current: cur}
	for _, p := range providers {
		s.Providers = append(s.Providers, ImageryProvider{ID: p.id, Signup: p.signup, Attribution: p.attribution})
	}
	return s
}

// ImageryTest is the result of a test download.
type ImageryTest struct {
	OK       bool   `json:"ok"`
	Code     string `json:"code"` // noKey, badURL, auth, notFound, network, notImage, other
	Detail   string `json:"detail"`
	TileSize int    `json:"tileSize"`
}

// testLocation is where the test tile is taken: the current track if there is
// one, otherwise the Mont Blanc massif.
func (a *App) testLocation() (float64, float64) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.last != nil && len(a.last.Track) > 0 {
		t := a.last.Track[len(a.last.Track)/2]
		return t.Lat, t.Lon
	}
	return 45.8326, 6.8652
}

func tileXY(lat, lon float64, z int) (int, int) {
	n := math.Exp2(float64(z))
	x := int((lon + 180) / 360 * n)
	r := lat * math.Pi / 180
	y := int((1 - math.Log(math.Tan(r)+1/math.Cos(r))/math.Pi) / 2 * n)
	return max(0, min(int(n)-1, x)), max(0, min(int(n)-1, y))
}

// TestImagery downloads one tile with the given setting (not saved).
func (a *App) TestImagery(im Imagery) ImageryTest {
	im, err := im.normalize()
	if err != nil {
		return ImageryTest{Code: err.Error()}
	}
	if im.Provider == "" {
		return ImageryTest{OK: true}
	}
	src := im.source()
	lat, lon := a.testLocation()
	x, y := tileXY(lat, lon, 14)
	b, err := a.tiles.fetch(src, src.url(14, x, y))
	if err != nil {
		res := ImageryTest{Code: "other", Detail: err.Error()}
		var se *httpStatusError
		switch {
		case errors.As(err, &se) && (se.code == 401 || se.code == 403):
			res.Code = "auth"
		case errors.As(err, &se) && se.code == 404:
			res.Code = "notFound"
		case errors.As(err, &se):
			res.Code = "other"
		case strings.Contains(err.Error(), "did not return an image"):
			res.Code = "notImage"
		default:
			res.Code = "network"
		}
		logger.Info("imagery test failed", "provider", im.Provider, "code", res.Code)
		return res
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(b))
	if err != nil {
		return ImageryTest{Code: "notImage", Detail: err.Error()}
	}
	logger.Info("imagery test ok", "provider", im.Provider, "tile", cfg.Width)
	return ImageryTest{OK: true, TileSize: cfg.Width}
}

// SaveImagery stores the setting. It returns an error code ("" when saved).
func (a *App) SaveImagery(im Imagery) string {
	im, err := im.normalize()
	if err != nil {
		return err.Error()
	}
	if im.Provider != "" && im.TileSize != 256 && im.TileSize != 512 {
		im.TileSize = 0 // detected on first use
	}
	a.mu.Lock()
	a.cfg.Imagery = im
	a.sat = im.source()
	c := a.cfg
	a.mu.Unlock()
	saveConfig(c)
	logger.Info("imagery saved", "provider", im.Provider)
	return ""
}

// satSource is used by the tile handler for /tiles/sat/…
func (a *App) satSource() *tileSource {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.sat
}

// ImageryInfo tells the map and the video renderer which imagery to use.
type ImageryInfo struct {
	Satellite   bool   `json:"satellite"`
	Provider    string `json:"provider"`
	TileURL     string `json:"tileURL"`
	TileSize    int    `json:"tileSize"`
	MaxZoom     int    `json:"maxZoom"`
	Attribution string `json:"attribution"`
}

const topoAttribution = "© OpenStreetMap contributors, SRTM · © OpenTopoMap (CC-BY-SA)"

// ImageryInfo returns the satellite source, or OpenTopoMap when none is set.
func (a *App) ImageryInfo() ImageryInfo {
	a.mu.Lock()
	im, src := a.cfg.Imagery, a.sat
	a.mu.Unlock()
	if src == nil {
		return ImageryInfo{TileURL: "/tiles/topo/{z}/{x}/{y}", TileSize: 256, MaxZoom: 17, Attribution: topoAttribution}
	}
	size := im.TileSize
	if size == 0 { // not tested yet: look at one tile
		if t := a.TestImagery(im); t.OK && (t.TileSize == 256 || t.TileSize == 512) {
			size = t.TileSize
			a.mu.Lock()
			if a.cfg.Imagery.Provider == im.Provider {
				a.cfg.Imagery.TileSize = size
				saveConfig(a.cfg)
			}
			a.mu.Unlock()
		} else {
			size = 256
		}
	}
	return ImageryInfo{Satellite: true, Provider: im.Provider, TileURL: "/tiles/sat/{z}/{x}/{y}?v=" + src.name[len(src.name)-8:],
		TileSize: size, MaxZoom: src.maxZ, Attribution: im.attribution()}
}
