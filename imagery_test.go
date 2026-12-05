package main

import (
	"image"
	"image/color"
	"strings"
	"testing"
)

func TestImageryNormalize(t *testing.T) {
	cases := []struct {
		in   Imagery
		err  error
		prov string
	}{
		{Imagery{}, nil, ""},
		{Imagery{Provider: "google", Key: "x"}, nil, ""}, // not offered: treated as none
		{Imagery{Provider: "maptiler"}, errImgNoKey, "maptiler"},
		{Imagery{Provider: "maptiler", Key: " abc "}, nil, "maptiler"},
		{Imagery{Provider: "custom", URL: "https://t.example.com/{z}/{x}/{y}.jpg"}, nil, "custom"},
		{Imagery{Provider: "custom", URL: "https://t.example.com/{z}/{x}/{-y}.png"}, nil, "custom"},
		{Imagery{Provider: "custom", URL: "ftp://t.example.com/{z}/{x}/{y}"}, errImgURL, "custom"},
		{Imagery{Provider: "custom", URL: "https://t.example.com/tiles"}, errImgURL, "custom"},
	}
	for _, c := range cases {
		got, err := c.in.normalize()
		if err != c.err || got.Provider != c.prov {
			t.Errorf("%+v: got %+v, %v", c.in, got, err)
		}
	}
}

func TestImagerySource(t *testing.T) {
	src := Imagery{Provider: "maptiler", Key: "k&1"}.source()
	if u := src.url(14, 8520, 5835); u != "https://api.maptiler.com/tiles/satellite-v2/14/8520/5835.jpg?key=k%261" {
		t.Errorf("maptiler url %s", u)
	}
	az := Imagery{Provider: "azure", Key: "secret"}.source()
	if u := az.url(3, 1, 2); strings.Contains(u, "secret") || az.header["subscription-key"] != "secret" {
		t.Errorf("azure key must go in a header: %s %v", u, az.header)
	}
	c := Imagery{Provider: "custom", URL: "https://t.example.com/{z}/{x}/{-y}.png"}.source()
	if u := c.url(2, 1, 0); u != "https://t.example.com/2/1/3.png" {
		t.Errorf("tms url %s", u)
	}
	if (Imagery{Provider: "mapbox"}).source() != nil {
		t.Error("no key: no source")
	}
	a, b := Imagery{Provider: "custom", URL: "https://a/{z}/{x}/{y}"}, Imagery{Provider: "custom", URL: "https://b/{z}/{x}/{y}"}
	if a.cacheName() == b.cacheName() {
		t.Error("custom URLs must not share a cache")
	}
}

func TestTileXY(t *testing.T) {
	x, y := tileXY(46.3125, 6.6085, 13)
	if x != 4246 || y != 2904 {
		t.Errorf("tileXY = %d,%d", x, y)
	}
}

func TestTerrariumAndGain(t *testing.T) {
	img := image.NewNRGBA(image.Rect(0, 0, 1, 1))
	// 1000 m = 33768 → R=131, G=232, B=0
	img.Set(0, 0, color.NRGBA{131, 232, 0, 255})
	if e := terrarium(img, 0, 0); e != 1000 {
		t.Errorf("terrarium = %v", e)
	}
	if g := elevationGain([]float64{100, 102, 99, 110, 108, 130, 125, 160}); g != 60 {
		t.Errorf("gain = %v", g)
	}
	if g := elevationGain(nil); g != 0 {
		t.Errorf("gain nil = %v", g)
	}
}
