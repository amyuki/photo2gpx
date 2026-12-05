package main

// Ground elevation from the Terrarium terrain tiles (see tiles.go, source
// "dem"). Used for the altitude and profile of the 3D video, so the numbers
// match the terrain shown, also when the route file has no elevations.

import (
	"bytes"
	"image"
	"image/png"
	"math"
	"sync"
)

type demTile struct {
	img  image.Image
	size int
}

type demSampler struct {
	h     *tileHandler
	z     int
	mu    sync.Mutex
	tiles map[[2]int]*demTile
}

// newDEMSampler picks a zoom so that the area needs at most ~40 tiles.
func newDEMSampler(h *tileHandler, minLat, minLon, maxLat, maxLon float64) *demSampler {
	z := 13
	for ; z > 8; z-- {
		x0, y0 := tileXY(maxLat, minLon, z)
		x1, y1 := tileXY(minLat, maxLon, z)
		if (x1-x0+1)*(y1-y0+1) <= 40 {
			break
		}
	}
	return &demSampler{h: h, z: z, tiles: map[[2]int]*demTile{}}
}

func (d *demSampler) tile(x, y int) *demTile {
	k := [2]int{x, y}
	d.mu.Lock()
	t, ok := d.tiles[k]
	d.mu.Unlock()
	if ok {
		return t
	}
	b, err := d.h.get("dem", d.z, x, y)
	if err == nil {
		if img, err := png.Decode(bytes.NewReader(b)); err == nil {
			t = &demTile{img: img, size: img.Bounds().Dx()}
		}
	}
	d.mu.Lock()
	d.tiles[k] = t // nil is remembered too: no retry for a missing tile
	d.mu.Unlock()
	return t
}

// prefetch downloads the tiles covering the points in parallel.
func (d *demSampler) prefetch(lat, lon []float64) {
	need := map[[2]int]bool{}
	for i := range lat {
		x, y := tileXY(lat[i], lon[i], d.z)
		need[[2]int{x, y}] = true
	}
	var wg sync.WaitGroup
	for k := range need {
		wg.Add(1)
		go func(k [2]int) { defer wg.Done(); d.tile(k[0], k[1]) }(k)
	}
	wg.Wait()
}

func terrarium(img image.Image, x, y int) float64 {
	r, g, b, _ := img.At(x, y).RGBA()
	return float64(r>>8)*256 + float64(g>>8) + float64(b>>8)/256 - 32768
}

// at returns the bilinear-interpolated elevation in metres.
func (d *demSampler) at(lat, lon float64) (float64, bool) {
	n := math.Exp2(float64(d.z))
	fx := (lon + 180) / 360 * n
	r := lat * math.Pi / 180
	fy := (1 - math.Log(math.Tan(r)+1/math.Cos(r))/math.Pi) / 2 * n
	tx, ty := int(fx), int(fy)
	t := d.tile(tx, ty)
	if t == nil {
		return 0, false
	}
	px := (fx-float64(tx))*float64(t.size) - 0.5
	py := (fy-float64(ty))*float64(t.size) - 0.5
	x0, y0 := int(math.Floor(px)), int(math.Floor(py))
	ax, ay := px-float64(x0), py-float64(y0)
	clamp := func(v int) int { return max(0, min(t.size-1, v)) }
	b := t.img.Bounds().Min
	e := func(x, y int) float64 { return terrarium(t.img, b.X+clamp(x), b.Y+clamp(y)) }
	v := e(x0, y0)*(1-ax)*(1-ay) + e(x0+1, y0)*ax*(1-ay) + e(x0, y0+1)*(1-ax)*ay + e(x0+1, y0+1)*ax*ay
	return v, true
}

// elevationGain sums the climbs, ignoring wiggles smaller than 5 m.
func elevationGain(ele []float64) float64 {
	if len(ele) == 0 {
		return 0
	}
	const thr = 5.0
	gain, ref := 0.0, ele[0]
	for _, e := range ele[1:] {
		switch {
		case e > ref+thr:
			gain += e - ref
			ref = e
		case e < ref-thr:
			ref = e
		}
	}
	return gain
}
