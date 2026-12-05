package main

// Data and file handling for the 3D video. The video itself is rendered and
// encoded in the web view (frontend/dist/video.js): MapLibre GL draws the
// terrain frame by frame, WebCodecs encodes H.264 and mp4-muxer writes the
// MP4, which is passed here in chunks and written to the chosen file.

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/jpeg"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"photo2gpx/core"

	"github.com/wailsapp/wails/v2/pkg/runtime"
	"golang.org/x/image/draw"
)

// VideoPoint is one track point for the renderer.
type VideoPoint struct {
	Lat float64 `json:"lat"`
	Lon float64 `json:"lon"`
	Ele float64 `json:"ele"`
	T   int64   `json:"t"` // unix milliseconds
}

// VideoPhoto is one photo shown in the video.
type VideoPhoto struct {
	ID    string  `json:"id"`
	Lat   float64 `json:"lat"`
	Lon   float64 `json:"lon"`
	T     int64   `json:"t"`
	Local string  `json:"local"` // "15:04"
}

// VideoData is everything the renderer needs.
type VideoData struct {
	Ready     bool         `json:"ready"`
	Title     string       `json:"title"` // default title (route name)
	Date      string       `json:"date"`  // local date of the start, "2006-01-02"
	OffsetSec int          `json:"offsetSec"`
	Track     []VideoPoint `json:"track"`
	HasEle    bool         `json:"hasEle"`
	Photos    []VideoPhoto `json:"photos"`
	DistM     float64      `json:"distM"`
	GainM     float64      `json:"gainM"`
	DurMin    int          `json:"durMin"`
	Imagery   ImageryInfo  `json:"imagery"`
}

// VideoData prepares the track, altitudes and photos of the current result.
func (a *App) VideoData() VideoData {
	a.mu.Lock()
	r := a.last
	name := ""
	if a.route != nil {
		name = a.route.Name
	}
	a.mu.Unlock()
	if r == nil || len(r.Track) < 2 {
		return VideoData{}
	}
	off := 0
	for _, pr := range r.Points {
		if pr.Used {
			off = pr.Photo.OffsetSec
			break
		}
	}
	v := VideoData{Ready: true, Title: name, OffsetSec: off, DistM: r.DistM,
		Date:   r.Start.In(time.FixedZone("", off)).Format("2006-01-02"),
		DurMin: int(r.End.Sub(r.Start).Round(time.Minute).Minutes())}

	// track, without consecutive duplicates
	minLat, minLon, maxLat, maxLon := 90.0, 180.0, -90.0, -180.0
	var lat, lon []float64
	for _, t := range r.Track {
		if n := len(v.Track); n > 0 && v.Track[n-1].Lat == t.Lat && v.Track[n-1].Lon == t.Lon {
			continue
		}
		v.Track = append(v.Track, VideoPoint{Lat: t.Lat, Lon: t.Lon, Ele: t.Ele, T: t.Time.UnixMilli()})
		lat, lon = append(lat, t.Lat), append(lon, t.Lon)
		minLat, maxLat = min(minLat, t.Lat), max(maxLat, t.Lat)
		minLon, maxLon = min(minLon, t.Lon), max(maxLon, t.Lon)
	}

	// altitudes from the terrain model, so they match what is shown
	d := newDEMSampler(a.tiles, minLat, minLon, maxLat, maxLon)
	d.prefetch(lat, lon)
	ele := make([]float64, len(v.Track))
	ok := true
	for i, p := range v.Track {
		e, good := d.at(p.Lat, p.Lon)
		if !good {
			ok = false
			break
		}
		ele[i] = e
	}
	if !ok { // offline: fall back to the route's elevations if it has them
		ok = true
		for _, t := range r.Track {
			if !t.HasEle {
				ok = false
				break
			}
		}
		if ok {
			for i := range v.Track {
				ele[i] = v.Track[i].Ele
			}
		}
	}
	if ok {
		v.HasEle = true
		for i := range v.Track {
			v.Track[i].Ele = ele[i]
		}
		v.GainM = elevationGain(ele)
	} else {
		for i := range v.Track {
			v.Track[i].Ele = 0
		}
	}

	// photos placed on the track (same set as the GPX waypoints)
	for _, pr := range r.Points {
		if !pr.HasPos || !pr.Photo.HasTime {
			continue
		}
		v.Photos = append(v.Photos, VideoPhoto{ID: pr.Photo.ID, Lat: pr.Lat, Lon: pr.Lon, T: pr.Photo.Time.UnixMilli(),
			Local: pr.Photo.Time.In(time.FixedZone("", pr.Photo.OffsetSec)).Format("15:04")})
	}
	sort.Slice(v.Photos, func(i, j int) bool { return v.Photos[i].T < v.Photos[j].T })
	v.Imagery = a.ImageryInfo()
	logger.Info("video data", "points", len(v.Track), "photos", len(v.Photos), "dem_zoom", d.z, "elevation", v.HasEle, "satellite", v.Imagery.Satellite)
	return v
}

const videoPhotoMax = 1280 // longest side of the pictures shown in the video

// VideoPhotoImage returns an upright JPEG data URL of the photo, sized for the video.
func (a *App) VideoPhotoImage(id string) string {
	a.mu.Lock()
	p := a.photos[id]
	a.mu.Unlock()
	if p == nil {
		return ""
	}
	img := loadPhotoImage(p)
	if img == nil {
		return ""
	}
	img = orient(img, p.Orientation)
	b := img.Bounds()
	scale := min(float64(videoPhotoMax)/float64(max(b.Dx(), b.Dy())), 1)
	w, h := max(1, int(float64(b.Dx())*scale)), max(1, int(float64(b.Dy())*scale))
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.CatmullRom.Scale(dst, dst.Bounds(), img, b, draw.Src, nil)
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: 88}); err != nil {
		return ""
	}
	return "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

// loadPhotoImage decodes the full photo, or its embedded preview as a fallback.
func loadPhotoImage(p *core.Photo) image.Image {
	if f, err := os.Open(p.Path); err == nil {
		img, err := jpeg.Decode(f)
		f.Close()
		if err == nil {
			return img
		}
	}
	if len(p.Thumb) > 0 {
		if img, err := jpeg.Decode(bytes.NewReader(p.Thumb)); err == nil {
			return img
		}
	}
	return nil
}

// ---- writing the file --------------------------------------------------------------

type videoFile struct {
	f    *os.File
	part string
}

// ChooseVideoFile asks where to save the video. Returns "" when cancelled.
func (a *App) ChooseVideoFile(title string) string {
	a.mu.Lock()
	r := a.last
	dir := ""
	for _, p := range a.photos {
		dir = filepath.Dir(p.Path)
		break
	}
	a.mu.Unlock()
	date := ""
	if r != nil {
		date = r.Start.Format("2006-01-02") + "_"
	}
	if strings.TrimSpace(title) == "" {
		title = a.tr("defaultName")
	}
	def := badChars.ReplaceAllString(date+strings.TrimSpace(title), "_") + ".mp4"
	path, err := runtime.SaveFileDialog(a.ctx, runtime.SaveDialogOptions{
		Title:            a.tr("dlgVideo"),
		DefaultDirectory: dir,
		DefaultFilename:  def,
		Filters:          []runtime.FileFilter{{DisplayName: "MP4 (*.mp4)", Pattern: "*.mp4"}},
	})
	if err != nil || path == "" {
		return ""
	}
	if !strings.HasSuffix(strings.ToLower(path), ".mp4") {
		path += ".mp4"
	}
	return path
}

// VideoWrite appends a base64 chunk to the video being written to path.
// The data goes to a temporary ".part" file until VideoFinish.
func (a *App) VideoWrite(path, chunk string) string {
	b, err := base64.StdEncoding.DecodeString(chunk)
	if err != nil {
		return err.Error()
	}
	a.mu.Lock()
	vf := a.video[path]
	a.mu.Unlock()
	if vf == nil {
		part := path + ".part"
		f, err := os.Create(part)
		if err != nil {
			logger.Error("video write failed", "path", path, "err", err.Error())
			return err.Error()
		}
		vf = &videoFile{f: f, part: part}
		a.mu.Lock()
		a.video[path] = vf
		a.mu.Unlock()
	}
	if _, err := vf.f.Write(b); err != nil {
		a.VideoCancel(path)
		return err.Error()
	}
	return ""
}

// VideoFinish closes the file and gives it its final name.
func (a *App) VideoFinish(path string, frames int, seconds float64) string {
	a.mu.Lock()
	vf := a.video[path]
	delete(a.video, path)
	a.mu.Unlock()
	if vf == nil {
		return "no data"
	}
	if err := vf.f.Close(); err != nil {
		os.Remove(vf.part)
		return err.Error()
	}
	_ = os.Remove(path)
	if err := os.Rename(vf.part, path); err != nil {
		return err.Error()
	}
	logger.Info("video saved", "path", path, "frames", frames, "render_s", int(seconds))
	return ""
}

// VideoCancel removes a partly written video.
func (a *App) VideoCancel(path string) {
	a.mu.Lock()
	vf := a.video[path]
	delete(a.video, path)
	a.mu.Unlock()
	if vf != nil {
		vf.f.Close()
		os.Remove(vf.part)
	}
}

// RevealFile shows a saved file in Explorer / Finder.
func (a *App) RevealFile(path string) {
	if path == "" {
		return
	}
	if err := revealFile(path); err != nil {
		logger.Warn("reveal file failed", "err", err.Error())
	}
}
