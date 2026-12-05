// 3D video: a vertical (9:16) fly-over of the track, rendered frame by frame
// with MapLibre GL on 3D terrain, composed with the overlays on a 2D canvas,
// encoded to H.264 with WebCodecs and written as MP4 by mp4-muxer. The file is
// passed to the Go side in chunks (VideoWrite / VideoFinish).
//
// window.P2GVideo(ctx) returns { open() }. ctx: { api, t, lang(), toast, openImagery() }
window.P2GVideo = function (ctx) {
  "use strict";
  const { api, t } = ctx;
  const $ = (id) => document.getElementById(id);

  const W = 1080, H = 1920;          // output size
  const CW = 540, CH = 960, PR = 2;  // map container (CSS px) and pixel ratio
  const FPS = 30;
  const FONT = '"Segoe UI", "Microsoft JhengHei", "Microsoft YaHei", "PingFang TC", "PingFang SC", -apple-system, "Helvetica Neue", Arial, sans-serif';
  const ORANGE = "#ff5a1f", BLUE = "#1c7ed6", GREEN = "#2b8a3e", DARK = "#1f2421";

  let D = null;          // VideoData from Go
  let map = null, mapReady = null;
  let plan = null;       // timing and camera plan
  let photoImgs = {};    // id -> HTMLImageElement
  let brandImg = null;
  let state = "idle";    // idle | rendering | done
  let cancel = false;
  let savedPath = "";
  let lastBearing = null;
  let lastFrameInfo = null;

  // ---- helpers ------------------------------------------------------------------------
  function loadScript(src) {
    return new Promise((res, rej) => {
      const s = document.createElement("script");
      s.src = src; s.onload = res; s.onerror = () => rej(new Error("cannot load " + src));
      document.head.appendChild(s);
    });
  }
  function loadCSS(href) {
    const l = document.createElement("link"); l.rel = "stylesheet"; l.href = href; document.head.appendChild(l);
  }
  let libs = null;
  function loadLibs() {
    if (!libs) {
      loadCSS("vendor/maplibre/maplibre-gl.css");
      libs = Promise.all([loadScript("vendor/maplibre/maplibre-gl.js"), loadScript("vendor/mp4-muxer/mp4-muxer.js")]);
    }
    return libs;
  }
  function loadImage(src) {
    return new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = src; });
  }
  const lerp = (a, b, f) => a + (b - a) * f;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const ease = (x) => (x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2);
  const angDiff = (a, b) => { let d = b - a; while (d > 180) d -= 360; while (d < -180) d += 360; return d; };
  function hav(a, b) {
    const R = 6371000, r = Math.PI / 180, dl = (b.lat - a.lat) * r, dn = (b.lon - a.lon) * r;
    const x = Math.sin(dl / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dn / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(x));
  }
  function localDate(iso) {
    try {
      const [y, m, d] = iso.split("-").map(Number);
      return new Intl.DateTimeFormat(ctx.lang(), { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" }).format(new Date(Date.UTC(y, m - 1, d)));
    } catch (e) { return iso; }
  }
  function fmtKm(m) { const k = m / 1000; return (k >= 100 ? k.toFixed(0) : k.toFixed(1)); }
  function fmtTime(ms) { return new Date(ms + D.offsetSec * 1000).toISOString().slice(11, 16); }

  // ---- track geometry -------------------------------------------------------------------
  let tr = [], cum = [];
  function prepTrack() {
    tr = D.track; cum = [0];
    for (let i = 1; i < tr.length; i++) cum.push(cum[i - 1] + hav(tr[i - 1], tr[i]));
  }
  function at(s) {
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (cum[m] < s) lo = m; else hi = m; }
    const a = tr[lo], b = tr[hi];
    const f = clamp((s - cum[lo]) / ((cum[hi] - cum[lo]) || 1), 0, 1);
    return { lat: lerp(a.lat, b.lat, f), lon: lerp(a.lon, b.lon, f), ele: lerp(a.ele, b.ele, f), t: lerp(a.t, b.t, f), i: hi };
  }
  function sAtTime(ms) {
    if (ms <= tr[0].t) return 0;
    for (let i = 1; i < tr.length; i++) {
      if (tr[i].t >= ms) {
        const f = (ms - tr[i - 1].t) / ((tr[i].t - tr[i - 1].t) || 1);
        return lerp(cum[i - 1], cum[i], f);
      }
    }
    return cum[cum.length - 1];
  }
  function bearing(p, q) {
    const r = Math.PI / 180;
    const y = Math.sin((q.lon - p.lon) * r) * Math.cos(q.lat * r);
    const x = Math.cos(p.lat * r) * Math.sin(q.lat * r) - Math.sin(p.lat * r) * Math.cos(q.lat * r) * Math.cos((q.lon - p.lon) * r);
    return Math.atan2(y, x) / r;
  }
  function bearingAt(s) {
    const S = cum[cum.length - 1];
    return bearing(at(Math.max(0, s - plan.look * 0.15)), at(Math.min(S, s + plan.look)));
  }

  // ---- plan -----------------------------------------------------------------------------
  const MAXSHOW = 3;     // photos shown one after the other at a stop
  // per length: intro, outro, shortest flight, share of the video for photos
  const LENGTHS = {
    15: { intro: 1.8, outro: 2.0, flyMin: 6, photoShare: 0.4 },
    30: { intro: 2.4, outro: 2.6, flyMin: 10, photoShare: 0.45 },
    60: { intro: 2.6, outro: 3.0, flyMin: 16, photoShare: 0.5 },
  };

  // The video has exactly the chosen length. Photos get at most a share of it:
  // close photos are grouped into stops, shown more briefly, and stops are
  // merged until they fit; the flight gets the rest of the time.
  function makePlan(withPhotos, T) {
    const L = LENGTHS[T] || LENGTHS[30];
    const S = cum[cum.length - 1];
    const photos = withPhotos ? D.photos.filter((p) => photoImgs[p.id] !== null).map((p) => ({ ...p, s: sAtTime(p.t) })) : [];
    photos.sort((a, b) => a.s - b.s || a.t - b.t);

    const budget = Math.min(T * L.photoShare, T - L.intro - L.outro - L.flyMin);
    const stops = allocate(photos, S, budget);
    const used = () => stops.reduce((a, st) => a + st.secs, 0);
    const fly = Math.max(L.flyMin, T - L.intro - L.outro - used());
    const INTRO = L.intro, OUTRO = L.outro;

    const v = S / fly; // metres per second of video
    const lat0 = tr[0].lat;
    const mpp = Math.max(v / 144, 0.3);
    let zoom = Math.log2((78271.5 * Math.cos((lat0 * Math.PI) / 180)) / mpp);
    zoom = clamp(zoom, 11.5, 16);
    const p = {
      S, fly, photos, stops, zoom,
      look: clamp(v * 1.8, 150, 4000),
      fIntro: Math.round(INTRO * FPS), fFly: Math.round(fly * FPS), fOutro: Math.round(OUTRO * FPS),
    };
    for (const st of stops) st.frames = Math.round(st.secs * FPS);
    p.fStops = stops.reduce((a, st) => a + st.frames, 0);
    p.total = p.fIntro + p.fFly + p.fStops + p.fOutro;
    // overview camera that shows the whole track
    const b = new maplibregl.LngLatBounds();
    tr.forEach((q) => b.extend([q.lon, q.lat]));
    const cam = map.cameraForBounds(b, { padding: { top: 330, bottom: 300, left: 50, right: 50 } }) || { center: b.getCenter(), zoom: 13 };
    const c = maplibregl.LngLat.convert(cam.center);
    p.overview = { center: [c.lng, c.lat], zoom: Math.min(cam.zoom - 0.15, 16) };
    return p;
  }

  // Photos are shown at stops along the track. Priority: as many stops as
  // the time allows (one photo each), then more photos per stop, up to
  // MAXSHOW. Photos within `gap` metres of a stop's first photo belong to
  // that stop; when even one photo per stop does not fit, the time per photo
  // is shortened, then neighbouring stops are merged. Photos not shown are
  // counted in the "+N" badge.
  const stopSecs = (n, pace) => (0.95 + 0.6 * n) * pace;
  function cluster(photos, gap) {
    const stops = [];
    for (const p of photos) {
      const last = stops[stops.length - 1];
      if (last && p.s - last.s <= gap) last.photos.push(p);
      else stops.push({ s: p.s, photos: [p] });
    }
    return stops;
  }
  function allocate(photos, S, budget) {
    if (!photos.length || budget <= 0) return [];
    let gap = Math.max(S / 60, 25), pace = 1, stops = cluster(photos, gap);
    const one = () => stops.length * stopSecs(1, pace);
    while (one() > budget && pace > 0.66) pace -= 0.05;
    while (one() > budget && stops.length > 1) { gap *= 1.3; stops = cluster(photos, gap); }
    for (const st of stops) st.n = 1;
    // spare time: add photos to the stops with the most photos first
    let left = budget - one();
    const extraCost = 0.6 * pace;
    for (let round = 2; round <= MAXSHOW && left >= extraCost; round++) {
      const cand = stops.filter((st) => st.photos.length >= round).sort((a, b) => b.photos.length - a.photos.length);
      for (const st of cand) {
        if (left < extraCost) break;
        st.n = round; left -= extraCost;
      }
    }
    for (const st of stops) {
      const k = st.photos.length, n = Math.min(st.n, k);
      // spread the shown photos over the stop: first, middle, last…
      const idx = n === 1 ? [0] : Array.from({ length: n }, (_, i) => Math.round((i * (k - 1)) / (n - 1)));
      st.show = [...new Set(idx)].map((i) => st.photos[i]);
      st.extra = k - st.show.length;
      st.secs = stopSecs(st.show.length, pace);
    }
    return stops;
  }

  // Camera tilt during the flight, and the space above the current position
  // (CSS px) so more of the way ahead is in view. Overview tilt at both ends.
  const PITCH = 52, PAD = 180, PITCH_OVERVIEW = 42;

  // camera and state for frame f
  function frameState(f) {
    const P = plan;
    let s = 0, cam, card = null, cardT = 0, titleO = 0, hudO = 1;
    const flyCam = (s) => {
      const p = at(s);
      let b = bearingAt(s);
      if (lastBearing !== null) b = lastBearing + angDiff(lastBearing, b) * 0.08;
      lastBearing = b;
      return { center: [p.lon, p.lat], zoom: P.zoom, pitch: PITCH, bearing: b, padding: { top: PAD, bottom: 0, left: 0, right: 0 } };
    };
    if (f < P.fIntro) {
      const u = f / P.fIntro;
      titleO = u < 0.72 ? 1 : 1 - (u - 0.72) / 0.28;
      hudO = u < 0.6 ? 0 : (u - 0.6) / 0.4;
      const start = at(0), b0 = bearingAt(0);
      const e = ease(clamp((u - 0.3) / 0.7, 0, 1));
      const ob = -12 + 12 * clamp(u / 0.3, 0, 1); // slow turn while the title shows
      cam = {
        center: [lerp(P.overview.center[0], start.lon, e), lerp(P.overview.center[1], start.lat, e)],
        zoom: lerp(P.overview.zoom, P.zoom, e), pitch: lerp(PITCH_OVERVIEW, PITCH, e),
        bearing: lerp(ob, b0, e), padding: { top: lerp(0, PAD, e), bottom: 0, left: 0, right: 0 },
      };
      lastBearing = cam.bearing;
    } else {
      let g = f - P.fIntro;
      const flyEnd = P.fIntro + P.fFly + P.fStops;
      if (f >= flyEnd) {
        s = P.S;
        const u = clamp((f - flyEnd) / (P.fOutro * 0.8), 0, 1), e = ease(u);
        if (!P.endCam) P.endCam = flyCam(s);
        const E = P.endCam;
        cam = {
          center: [lerp(E.center[0], P.overview.center[0], e), lerp(E.center[1], P.overview.center[1], e)],
          zoom: lerp(E.zoom, P.overview.zoom, e), pitch: lerp(PITCH, PITCH_OVERVIEW, e),
          bearing: E.bearing + angDiff(E.bearing, 0) * e, padding: { top: lerp(PAD, 0, e), bottom: 0, left: 0, right: 0 },
        };
        titleO = clamp((u - 0.45) / 0.55, 0, 1);
      } else {
        const speed = P.S / P.fFly;
        let moving = g;
        for (const st of P.stops) {
          const reach = st.s / speed;
          if (moving < reach) break;
          if (moving < reach + st.frames) { card = st; cardT = (moving - reach) / st.frames; moving = reach; break; }
          moving -= st.frames;
        }
        s = Math.min(P.S, moving * speed);
        cam = flyCam(s);
      }
    }
    return { s, cam, card, cardT, titleO, hudO };
  }

  // ---- map ------------------------------------------------------------------------------
  function buildMap() {
    const stage = $("vidStage");
    stage.innerHTML = "";
    const im = D.imagery;
    const empty = { type: "Feature", geometry: { type: "LineString", coordinates: [] } };
    map = new maplibregl.Map({
      container: stage, interactive: false, attributionControl: false, fadeDuration: 0, pixelRatio: PR,
      canvasContextAttributes: { preserveDrawingBuffer: true, antialias: true },
      maxPitch: 85,
      style: {
        version: 8,
        sources: {
          base: { type: "raster", tiles: [im.tileURL], tileSize: im.tileSize, maxzoom: im.maxZoom },
          dem: { type: "raster-dem", tiles: ["/tiles/dem/{z}/{x}/{y}"], encoding: "terrarium", tileSize: 256, maxzoom: 15 },
          full: { type: "geojson", data: { type: "Feature", geometry: { type: "LineString", coordinates: tr.map((q) => [q.lon, q.lat]) } } },
          prog: { type: "geojson", data: empty },
          pos: { type: "geojson", data: { type: "Feature", geometry: { type: "Point", coordinates: [tr[0].lon, tr[0].lat] } } },
          pho: { type: "geojson", data: { type: "FeatureCollection", features: [] } },
        },
        layers: [
          // shown only where a map tile is missing (see BGCOLOR)
          { id: "bg", type: "background", paint: { "background-color": BGCOLOR } },
          { id: "base", type: "raster", source: "base", paint: Object.assign({ "raster-fade-duration": 0 }, im.satellite ? { "raster-saturation": 0.1, "raster-contrast": 0.08 } : {}) },
          { id: "full", type: "line", source: "full", paint: { "line-color": "#ffffff", "line-width": 4, "line-opacity": 0.6 }, layout: { "line-cap": "round", "line-join": "round" } },
          { id: "progc", type: "line", source: "prog", paint: { "line-color": "#ffffff", "line-width": 10 }, layout: { "line-cap": "round", "line-join": "round" } },
          { id: "prog", type: "line", source: "prog", paint: { "line-color": ORANGE, "line-width": 6 }, layout: { "line-cap": "round", "line-join": "round" } },
          { id: "pho", type: "circle", source: "pho", paint: { "circle-radius": 8, "circle-color": BLUE, "circle-stroke-color": "#fff", "circle-stroke-width": 3, "circle-pitch-alignment": "map" } },
          { id: "pos", type: "circle", source: "pos", paint: { "circle-radius": 10, "circle-color": ORANGE, "circle-stroke-color": "#fff", "circle-stroke-width": 4 } },
        ],
        terrain: { source: "dem", exaggeration: 1.3 },
        // no MapLibre sky: it came out black on some graphics cards. The area
        // above the terrain stays transparent and compose() paints the sky.
      },
      center: [tr[0].lon, tr[0].lat], zoom: 12, pitch: 45,
    });
    failed = new Map();
    map.on("error", (e) => {
      if (e && e.tile && e.sourceId) {
        const c = e.tile.tileID.canonical;
        failed.set(e.sourceId + "/" + c.z + "/" + c.x + "/" + c.y, { src: e.sourceId, z: c.z, x: c.x, y: c.y });
        tileErrors++;
      }
    });
    mapReady = new Promise((res, rej) => {
      map.once("load", res);
      setTimeout(() => rej(new Error("map timeout")), 60000);
    });
  }
  function setPhotoDots(on) {
    const feats = on ? plan.stops.map((p) => { const q = at(p.s); return { type: "Feature", geometry: { type: "Point", coordinates: [q.lon, q.lat] } }; }) : [];
    map.getSource("pho").setData({ type: "FeatureCollection", features: feats });
  }

  function waitIdle(timeout) {
    return new Promise((res) => {
      let done = false;
      const fin = () => { if (!done) { done = true; clearInterval(poll); requestAnimationFrame(() => res()); } };
      map.once("idle", fin);
      // "idle" may not come if nothing changes; tiles loaded is just as good
      const poll = setInterval(() => { if (map.loaded() && map.areTilesLoaded()) fin(); else map.triggerRepaint(); }, 100);
      setTimeout(() => { if (!done) idleTimeouts++; fin(); }, timeout);
      map.triggerRepaint();
    });
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Waits until every tile of the frame is there. Tiles that failed to load
  // (busy or slow tile server) are requested again a few times.
  let failed = new Map(), tileErrors = 0, tilesMissing = 0;
  async function settle() {
    await waitIdle(30000);
    for (let attempt = 1; attempt <= 4 && failed.size; attempt++) {
      const bySrc = {};
      failed.forEach((t) => (bySrc[t.src] = bySrc[t.src] || []).push({ z: t.z, x: t.x, y: t.y }));
      failed.clear();
      await sleep(600 * attempt);
      for (const src in bySrc) { try { map.refreshTiles(src, bySrc[src]); } catch (e) {} }
      await waitIdle(30000);
    }
    if (failed.size) { tilesMissing += failed.size; failed.clear(); }
    // "idle" can come before the terrain and imagery of the new view are
    // drawn (on a fast graphics card it comes after ~12 ms): look at the
    // picture itself and wait until no part of the map is missing.
    const t0 = performance.now(), limit = holesLeft > 5 ? 1500 : 8000;
    let first = null, repaints = 0;
    for (;;) {
      const h = holes();
      if (h.tr + h.bg <= 3) break;
      if (!first) first = Object.assign(h, mapState());
      if (performance.now() - t0 > limit) { holesLeft++; break; }
      // MapLibre recomputes which imagery tiles are needed only when its
      // sources are marked dirty (camera moves, new data). The terrain under
      // the camera can still change after that, leaving parts of the view
      // without tiles while it reports everything loaded. Ask it to
      // recompute (internal flag) and draw again.
      map._sourcesDirty = true;
      map.triggerRepaint();
      repaints++;
      await sleep(25);
    }
    // diagnostics: what MapLibre reported when the picture still had gaps
    if (first && perf.log) {
      diag.frames++;
      diag.repaints += repaints;
      const h = holes();
      if (h.tr + h.bg > 3 && diag.logged < 5) { // log only gaps that could not be fixed
        diag.logged++;
        api("LogVideo", `gap at idle: transparent ${first.tr} background ${first.bg}; ${first.state}; fixed after ${repaints} repaints / ${Math.round(performance.now() - t0)} ms` +
          (h.tr + h.bg > 3 ? ` (NOT fixed: transparent ${h.tr} background ${h.bg})` : "") + `; gl error ${glError()}`);
      }
    }
  }
  const diag = { frames: 0, repaints: 0, logged: 0 };
  // tile states as MapLibre sees them (internal fields, for diagnostics only)
  function mapState() {
    try {
      const c0 = map.getCenter(), tf = map.transform;
      const parts = [`camera ${c0.lng.toFixed(4)},${c0.lat.toFixed(4)} z${map.getZoom().toFixed(2)} pitch ${map.getPitch().toFixed(0)} bearing ${map.getBearing().toFixed(0)} pad ${map.getPadding().top.toFixed(0)} elev ${tf.elevation.toFixed(0)} far ${tf.farZ.toFixed(0)}`];
      for (const id of ["base", "dem"]) {
        const c = {};
        map.style.tileManagers[id]._inViewTiles.getAllTiles().forEach((t) => (c[t.state] = (c[t.state] || 0) + 1));
        parts.push(id + " " + JSON.stringify(c));
      }
      const rt = map.terrain.tileManager.getRenderableTiles();
      const noRtt = rt.filter((t) => !t.rtt || !t.rtt.length).length;
      const pool = map.painter.renderToTexture.pool._objects.length;
      parts.push(`terrain tiles ${rt.length} [${rt.map((t) => t.tileID.canonical.z + "/" + t.tileID.canonical.x + "/" + t.tileID.canonical.y).join(" ")}] (without texture ${noRtt}), rtt pool ${pool}/30, loaded ${map.loaded()} tilesLoaded ${map.areTilesLoaded()}`);
      return { state: parts.join(", ") };
    } catch (e) { return { state: "state n/a: " + e.message }; }
  }
  function glError() {
    try { const gl = map.painter.context.gl; return gl.getError(); } catch (e) { return "n/a"; }
  }
  function gpuInfo() {
    try {
      const gl = map.painter.context.gl;
      const ext = gl.getExtension("WEBGL_debug_renderer_info");
      const r = ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER);
      return `${r}; webgl${gl instanceof WebGL2RenderingContext ? 2 : 1}; max texture ${gl.getParameter(gl.MAX_TEXTURE_SIZE)}; dpr ${window.devicePixelRatio}; canvas ${map.getCanvas().width}x${map.getCanvas().height}`;
    } catch (e) { return "gpu n/a"; }
  }
  // number of (nearly) transparent samples in a small copy of the map image
  const probe = document.createElement("canvas");
  probe.width = 54; probe.height = 96;
  const pg = probe.getContext("2d", { willReadFrequently: true });
  let idleTimeouts = 0, holesLeft = 0;
  // Missing map tiles show the background colour, which is the same as the
  // haze at the top of the picture, so a gap far away blends in.
  const BGCOLOR = "#cddce9";
  // Diagnostics: transparent and background-coloured samples of the map image.
  function holes() {
    pg.clearRect(0, 0, 54, 96);
    pg.drawImage(map.getCanvas(), 0, 0, 54, 96);
    const d = pg.getImageData(0, 0, 54, 96).data;
    let tr = 0, semi = 0, bg = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i + 3] < 20) tr++;
      else if (d[i + 3] < 250) semi++;
      else if (Math.abs(d[i] - 205) < 3 && Math.abs(d[i + 1] - 220) < 3 && Math.abs(d[i + 2] - 233) < 3) bg++;
    }
    return { tr, semi, bg };
  }

  function setCamera(cam) { map.jumpTo(cam); }

  async function drawFrame(f) {
    const st = frameState(f);
    setCamera(st.cam);
    const p = at(st.s);
    const coords = tr.slice(0, p.i).map((q) => [q.lon, q.lat]);
    coords.push([p.lon, p.lat]);
    map.getSource("prog").setData({ type: "Feature", geometry: { type: "LineString", coordinates: coords.length > 1 ? coords : [coords[0], coords[0]] } });
    map.getSource("pos").setData({ type: "Feature", geometry: { type: "Point", coordinates: [p.lon, p.lat] } });
    const t0 = performance.now();
    await settle();
    const t1 = performance.now();
    lastFrameInfo = { st, p };
    compose();
    const t2 = performance.now();
    perf.wait += t1 - t0; perf.compose += t2 - t1; perf.n++;
  }
  const perf = { wait: 0, compose: 0, encode: 0, n: 0, log: false };

  // ---- 2D composition -------------------------------------------------------------------
  const out = document.createElement("canvas");
  out.width = W; out.height = H;
  let g = out.getContext("2d");
  // the fading photo cards are drawn here first, so they fade as one picture
  const scratch = document.createElement("canvas");
  scratch.width = W; scratch.height = H;
  const sg = scratch.getContext("2d");

  function roundRect(x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }
  function wrap(text, maxW, maxLines) {
    const lines = [];
    let cur = "";
    const parts = /[　-鿿＀-￯]/.test(text) ? Array.from(text) : text.split(/(\s+)/);
    for (const part of parts) {
      const tryS = cur + part;
      if (g.measureText(tryS.trim()).width > maxW && cur.trim()) {
        lines.push(cur.trim()); cur = part.trimStart();
      } else cur = tryS;
    }
    if (cur.trim()) lines.push(cur.trim());
    if (lines.length > maxLines) {
      const keep = lines.slice(0, maxLines);
      let last = keep[maxLines - 1];
      while (last && g.measureText(last + "…").width > maxW) last = last.slice(0, -1);
      keep[maxLines - 1] = last + "…";
      return keep;
    }
    return lines;
  }
  function pin(x, y, kind, label) {
    g.save();
    g.translate(x, y);
    g.shadowColor = "rgba(0,0,0,.45)"; g.shadowBlur = 12; g.shadowOffsetY = 4;
    // pointer
    g.fillStyle = "#fff";
    g.beginPath(); g.moveTo(0, 0); g.lineTo(-15, -30); g.lineTo(15, -30); g.closePath(); g.fill();
    // head
    const cy = -58;
    g.beginPath(); g.arc(0, cy, 30, 0, Math.PI * 2); g.fillStyle = "#fff"; g.fill();
    g.shadowColor = "transparent";
    g.beginPath(); g.arc(0, cy, 24, 0, Math.PI * 2); g.fillStyle = kind === "start" ? GREEN : DARK; g.fill();
    if (kind === "start") {
      g.fillStyle = "#fff"; g.beginPath(); g.moveTo(-8, cy - 13); g.lineTo(14, cy); g.lineTo(-8, cy + 13); g.closePath(); g.fill();
    } else {
      const s = 5.2, x0 = -10, y0 = cy - 12;
      for (let r = 0; r < 4; r++) for (let c = 0; c < 4; c++) {
        g.fillStyle = (r + c) % 2 ? DARK : "#fff"; g.fillRect(x0 + c * s, y0 + r * s, s, s);
      }
      g.fillStyle = "#fff"; g.fillRect(x0 - 4, y0 - 1, 3, 30);
    }
    // label
    g.font = `800 27px ${FONT}`;
    const tw = g.measureText(label).width + 34, th = 44, ly = cy - 30 - 12 - th;
    g.shadowColor = "rgba(0,0,0,.45)"; g.shadowBlur = 14; g.shadowOffsetY = 4;
    roundRect(-tw / 2, ly, tw, th, th / 2); g.fillStyle = kind === "start" ? GREEN : DARK; g.fill();
    g.shadowColor = "transparent";
    g.lineWidth = 3; g.strokeStyle = "#fff"; g.stroke();
    g.fillStyle = "#fff"; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(label, 0, ly + th / 2 + 1);
    g.restore();
  }
  function cameraIcon(x, y, s, color) {
    g.save(); g.translate(x, y); g.scale(s, s); g.fillStyle = color;
    roundRect(0, 4, 24, 16, 3); g.fill();
    g.fillRect(7, 1, 10, 5);
    g.fillStyle = "#fff"; g.beginPath(); g.arc(12, 12, 5, 0, Math.PI * 2); g.fill();
    g.fillStyle = color; g.beginPath(); g.arc(12, 12, 3, 0, Math.PI * 2); g.fill();
    g.restore();
  }

  // one photo card, centred at (0,0) bottom, already transformed
  function card(img, label, extra) {
    const iw = 576, ih = clamp(Math.round((iw * img.height) / img.width), 380, 760);
    const cw = iw + 36, chh = ih + 18 + 66;
    g.save();
    g.translate(-cw / 2, -chh);
    g.shadowColor = "rgba(0,0,0,.45)"; g.shadowBlur = 60; g.shadowOffsetY = 24;
    roundRect(0, 0, cw, chh, 21); g.fillStyle = "#fff"; g.fill();
    g.shadowColor = "transparent";
    g.save(); roundRect(18, 18, iw, ih, 12); g.clip();
    const r = Math.max(iw / img.width, ih / img.height), sw = iw / r, sh = ih / r; // cover crop
    g.drawImage(img, (img.width - sw) / 2, (img.height - sh) / 2, sw, sh, 18, 18, iw, ih);
    g.restore();
    // caption row: time, "+N" badge and camera icon share one centre line
    const cy = ih + 18 + 33;
    g.textBaseline = "middle";
    g.fillStyle = DARK; g.font = `700 33px ${FONT}`; g.textAlign = "left";
    g.fillText(label, 24, cy + 1);
    if (extra > 0) {
      const txt = "+" + extra;
      g.font = `700 27px ${FONT}`;
      const w = g.measureText(txt).width + 28, x = cw - 24 - 34 - 14 - w;
      roundRect(x, cy - 20, w, 40, 20); g.fillStyle = "#eef0ee"; g.fill();
      g.fillStyle = "#5c625e"; g.textAlign = "center"; g.fillText(txt, x + w / 2, cy + 1);
    }
    g.textBaseline = "alphabetic";
    cameraIcon(cw - 24 - 34, cy - 10.5 * 1.4, 1.4, "#8a8f8b");
    g.restore();
  }
  function drawStop(stop, u) {
    const imgs = stop.show.map((p) => photoImgs[p.id]);
    const n = stop.show.length;
    // time line of the stop: 0.2 s pop-in, the photos, fade out in the last 0.25 s
    const total = stop.frames / FPS, popIn = 0.2 / total, fade = 0.25 / total;
    const span = (1 - fade) / n;
    const j = Math.min(n - 1, Math.floor(u / span));
    const lu = (u - j * span) / span; // progress within photo j
    const outT = u > 1 - fade ? (u - (1 - fade)) / fade : 0;
    const main = g;
    if (outT > 0) { g = sg; g.clearRect(0, 0, W, H); }
    g.save();
    g.translate(W / 2, H * 0.47);
    for (let k = Math.max(0, j - 2); k <= j; k++) {
      if (!imgs[k]) continue;
      g.save();
      if (k < j) { // earlier photos stay behind, tilted
        const d = j - k;
        g.rotate(((d % 2 ? 5 : -6) * Math.PI) / 180);
        g.scale(0.94 - 0.03 * d, 0.94 - 0.03 * d);
      } else {
        const inT = k === 0 ? Math.min(1, u / popIn) : Math.min(1, (lu * span * total) / 0.22);
        const sc = (k === 0 ? 0.6 : 0.82) + (k === 0 ? 0.4 : 0.18) * ease(inT) - 0.15 * outT;
        g.scale(sc, sc);
        g.rotate(((-3 + 2 * inT + (k % 2 ? 2 : 0)) * Math.PI) / 180);
        g.globalAlpha *= Math.min(inT * (k === 0 ? 1.5 : 3), 1);
      }
      card(imgs[k], stop.show[k].local, k === n - 1 ? stop.extra : 0);
      g.restore();
    }
    g.restore();
    if (outT > 0) {
      g = main;
      g.save(); g.globalAlpha = 1 - outT; g.drawImage(scratch, 0, 0); g.restore();
    }
  }

  function overlayText() {
    return {
      title: $("vidTitle").value.trim(),
      sub: $("vidSub").value.trim(),
    };
  }

  function compose() {
    if (!lastFrameInfo) return;
    const { st, p } = lastFrameInfo;
    const txt = overlayText();
    g.clearRect(0, 0, W, H);
    // sky behind the map (the map canvas is transparent above the horizon)
    const sky = g.createLinearGradient(0, 0, 0, H * 0.45);
    sky.addColorStop(0, "#6fa6dc"); sky.addColorStop(0.7, "#bcd6ee"); sky.addColorStop(1, "#e2edf5");
    g.fillStyle = sky; g.fillRect(0, 0, W, H);
    g.drawImage(map.getCanvas(), 0, 0, W, H);
    // light haze towards the top edge, like distance in the air; it also
    // hides any ragged edge of far-away terrain
    const haze = g.createLinearGradient(0, 0, 0, H * 0.2);
    haze.addColorStop(0, "rgba(205,220,233,.7)"); haze.addColorStop(1, "rgba(205,220,233,0)");
    g.fillStyle = haze; g.fillRect(0, 0, W, H * 0.2);
    // shading for readability
    let gr = g.createLinearGradient(0, 0, 0, H);
    gr.addColorStop(0, "rgba(0,0,0,.55)"); gr.addColorStop(0.22, "rgba(0,0,0,0)");
    gr.addColorStop(0.62, "rgba(0,0,0,0)"); gr.addColorStop(1, "rgba(0,0,0,.65)");
    g.fillStyle = gr; g.fillRect(0, 0, W, H);

    // start / finish pins
    const pts = [["start", tr[0], t("vStart")], ["end", tr[tr.length - 1], t("vFinish")]];
    for (const [kind, q, label] of pts) {
      const sp = map.project([q.lon, q.lat]);
      const x = sp.x * PR, y = sp.y * PR;
      // not over the stats and profile at the bottom
      const bottom = st.hudO > 0.01 ? H - 400 : H + 40;
      if (x > -80 && x < W + 80 && y > 60 && y < bottom) pin(x, y, kind, label);
    }

    g.textBaseline = "alphabetic";
    // title block
    if (st.titleO > 0.01) {
      g.save(); g.globalAlpha = st.titleO;
      g.shadowColor = "rgba(0,0,0,.5)"; g.shadowBlur = 16; g.shadowOffsetY = 3;
      g.fillStyle = "#fff"; g.textAlign = "left";
      let y = 105 + 66;
      if (txt.title) {
        g.font = `800 66px ${FONT}`;
        for (const line of wrap(txt.title, W - 132, 2)) { g.fillText(line, 66, y); y += 76; }
        y -= 76;
      }
      if (txt.sub) {
        g.font = `500 33px ${FONT}`; g.globalAlpha = st.titleO * 0.92;
        y += 54; g.fillText(wrap(txt.sub, W - 132, 1)[0], 66, y);
      }
      g.globalAlpha = st.titleO;
      // chips
      const chips = [fmtKm(plan.S) + " km"];
      if (D.hasEle) chips.push("↑ " + Math.round(D.gainM / 10) * 10 + " m");
      chips.push(t("vDur", { h: Math.floor(D.durMin / 60), m: String(D.durMin % 60).padStart(2, "0") }));
      g.font = `600 31px ${FONT}`; g.shadowColor = "transparent";
      let x = 66; y += 34;
      for (const c of chips) {
        const w = g.measureText(c).width + 42;
        roundRect(x, y, w, 56, 28); g.fillStyle = "rgba(255,255,255,.2)"; g.fill();
        g.lineWidth = 1.5; g.strokeStyle = "rgba(255,255,255,.35)"; g.stroke();
        g.fillStyle = "#fff"; g.fillText(c, x + 21, y + 39);
        x += w + 15;
      }
      g.restore();
    }

    // HUD
    if (st.hudO > 0.01) {
      g.save(); g.globalAlpha = st.hudO; g.fillStyle = "#fff";
      const base = D.hasEle ? H - 90 - 144 - 21 : H - 110;
      const cols = [[t("vTime"), fmtTime(p.t), ""], [t("vDist"), fmtKm(st.s), "km"]];
      if (D.hasEle) cols.push([t("vAlt"), String(Math.round(p.ele)), "m"]);
      cols.forEach(([k, v, unit], i) => {
        const align = i === 0 ? "left" : i === cols.length - 1 ? "right" : "center";
        const x = align === "left" ? 45 : align === "right" ? W - 45 : W / 2;
        g.textAlign = align;
        g.font = `600 25px ${FONT}`; g.globalAlpha = st.hudO * 0.78;
        g.fillText(k, x, base - 66);
        g.globalAlpha = st.hudO;
        g.font = `800 60px ${FONT}`;
        const vw = g.measureText(v).width;
        g.font = `600 33px ${FONT}`;
        const uw = unit ? g.measureText(unit).width + 5 : 0;
        let vx = align === "left" ? x : align === "right" ? x - uw - vw : x - (vw + uw) / 2;
        g.textAlign = "left";
        g.font = `800 60px ${FONT}`; g.fillText(v, vx, base);
        if (unit) { g.font = `600 33px ${FONT}`; g.fillText(unit, vx + vw + 5, base); }
      });
      if (D.hasEle) {
        const px = 45, pw = W - 90, py = H - 90 - 144, ph = 144;
        let emin = Infinity, emax = -Infinity;
        tr.forEach((q) => { emin = Math.min(emin, q.ele); emax = Math.max(emax, q.ele); });
        const span = Math.max(emax - emin, 50);
        const X = (s) => px + (s / plan.S) * pw, Y = (e) => py + ph - ((e - emin) / span) * (ph - 12);
        g.beginPath(); g.moveTo(px, py + ph);
        tr.forEach((q, i) => g.lineTo(X(cum[i]), Y(q.ele)));
        g.lineTo(px + pw, py + ph); g.closePath();
        g.fillStyle = "rgba(255,255,255,.22)"; g.fill();
        g.save(); g.beginPath(); g.rect(px, py - 10, X(st.s) - px, ph + 10); g.clip();
        g.beginPath(); g.moveTo(px, py + ph);
        tr.forEach((q, i) => g.lineTo(X(cum[i]), Y(q.ele)));
        g.lineTo(px + pw, py + ph); g.closePath();
        g.fillStyle = "#ff7a3d"; g.fill(); g.restore();
        g.beginPath(); g.arc(X(st.s), Y(p.ele), 10, 0, Math.PI * 2);
        g.fillStyle = "#fff"; g.fill(); g.lineWidth = 4.5; g.strokeStyle = "#ff7a3d"; g.stroke();
      }
      g.restore();
    }

    // photo cards
    if (st.card) drawStop(st.card, st.cardT);

    // brand and attribution
    g.save();
    g.globalAlpha = 0.9;
    if (brandImg) { roundRect(45, H - 27 - 33, 33, 33, 8); g.save(); g.clip(); g.drawImage(brandImg, 45, H - 27 - 33, 33, 33); g.restore(); }
    g.fillStyle = "#fff"; g.font = `600 23px ${FONT}`; g.textAlign = "left"; g.fillText("Photo2GPX", 90, H - 35);
    let attr = (D.imagery.attribution ? D.imagery.attribution + " · " : "") + "Terrain: Mapzen, AWS";
    let fs = 18;
    g.font = `500 ${fs}px ${FONT}`;
    while (g.measureText(attr).width > W - 330 && fs > 12) { fs--; g.font = `500 ${fs}px ${FONT}`; }
    g.globalAlpha = 0.78; g.textAlign = "right"; g.fillText(attr, W - 21, H - 21);
    g.restore();
  }

  // ---- dialog -----------------------------------------------------------------------------
  function setMsg(s) { $("vidMsg").textContent = s || ""; }
  function setUI(mode) {
    state = mode;
    const busyNow = mode === "rendering";
    $("vidTitle").disabled = $("vidSub").disabled = $("vidPhotos").disabled = busyNow;
    document.querySelectorAll("#vidLen button").forEach((b) => (b.disabled = busyNow));
    $("vidGo").hidden = mode !== "idle";
    $("vidCancel").textContent = busyNow ? t("vStop") : t("close");
    $("vidProgress").hidden = !busyNow;
    $("vidShow").hidden = mode !== "done";
    $("vidImgLink").disabled = busyNow;
  }
  let lenChoice = 30;
  try { lenChoice = Number(localStorage.getItem("videoLen")) || 30; } catch (e) {}
  if (![15, 30, 60].includes(lenChoice)) lenChoice = 30;
  const videoLen = () => lenChoice;
  function showLen() {
    document.querySelectorAll("#vidLen button").forEach((b) => {
      b.textContent = t("vSecs", { n: b.dataset.len });
      b.classList.toggle("on", Number(b.dataset.len) === lenChoice);
    });
  }
  document.querySelectorAll("#vidLen button").forEach((b) => {
    b.onclick = async () => {
      if (state === "rendering" || !plan) return;
      lenChoice = Number(b.dataset.len);
      try { localStorage.setItem("videoLen", String(lenChoice)); } catch (e) {}
      showLen();
      replan();
      await drawFrame(Math.round(plan.fIntro * 0.15));
    };
  });

  function updateInfo() {
    showLen();
    const n = $("vidPhotos").checked ? plan.photos.length : 0;
    $("vidStops").textContent = $("vidPhotos").checked && plan.stops.length ? t("vStops", { n: plan.stops.length, m: plan.stops.reduce((a, st) => a + st.show.length, 0) }) : "";
    const secs = Math.round(plan.total / FPS);
    $("vidInfo").textContent = t("vInfo", { s: secs });
    $("vidPhotosLbl").textContent = t("vPhotos", { n: D.photos.length });
    $("vidImg").textContent = D.imagery.satellite ? t("vImgSat", { p: t("prov_" + D.imagery.provider) }) : t("vImgTopo");
    $("vidImgLink").textContent = D.imagery.satellite ? t("vImgChange") : t("vImgAdd");
    return n;
  }
  function replan() {
    lastBearing = null;
    plan = makePlan($("vidPhotos").checked, videoLen());
    setPhotoDots($("vidPhotos").checked);
    updateInfo();
  }

  async function open() {
    if (state === "rendering") { $("vid").hidden = false; return; }
    setUI("idle");
    setMsg("");
    $("vid").hidden = false;
    $("vidPreview").classList.add("loading");
    try {
      await loadLibs();
    } catch (e) { setMsg(t("vErrLoad")); return; }
    D = await api("VideoData");
    if (!D.ready) { setMsg(t("w_noTrack")); return; }
    prepTrack();
    $("vidTitle").value = D.title || "";
    $("vidTitle").placeholder = t("vTitlePh");
    $("vidSub").value = localDate(D.date);
    $("vidPhotos").checked = D.photos.length > 0;
    $("vidPhotos").disabled = D.photos.length === 0;
    if (!brandImg) brandImg = await loadImage("icon.png");
    buildMap();
    try { await mapReady; } catch (e) { setMsg(t("vErrMap")); return; }
    photoImgs = {}; // filled when rendering; dots and timing use all photos for now
    replan();
    await drawFrame(Math.round(plan.fIntro * 0.15));
    $("vidPreview").classList.remove("loading");
  }

  // loads the pictures of the photos that will be shown; a photo that cannot
  // be read is dropped, which can change the stops, so repeat until stable
  async function loadPhotos() {
    let i = 0;
    for (;;) {
      replan();
      const need = [];
      plan.stops.forEach((st) => st.show.forEach((p) => { if (!(p.id in photoImgs)) need.push(p); }));
      if (!need.length) return;
      for (const p of need) {
        if (cancel) return;
        setMsg(t("vLoadingPhotos", { i: ++i, n: i + need.length - need.indexOf(p) - 1 }));
        const url = await api("VideoPhotoImage", p.id);
        photoImgs[p.id] = url ? await loadImage(url) : null;
      }
    }
  }

  // Encoder choice. Hardware H.264 encoders (Windows Media Foundation in
  // particular) can ignore the requested bitrate and produce blocky video, so
  // the software encoder is preferred; a hardware encoder is used with a fixed
  // quantizer if it supports one, and with a high bitrate otherwise.
  const BITRATE = 16_000_000, QP = 20;
  async function pickEncoder() {
    if (!("VideoEncoder" in window)) return null;
    const codecs = ["avc1.640028", "avc1.4d0028", "avc1.42e028"];
    const tries = [
      { hardwareAcceleration: "prefer-software", bitrateMode: "variable", bitrate: BITRATE },
      { hardwareAcceleration: "no-preference", bitrateMode: "quantizer" },
      { hardwareAcceleration: "no-preference", bitrateMode: "variable", bitrate: 24_000_000 },
    ];
    for (const extra of tries) {
      for (const codec of codecs) {
        const cfg = Object.assign({ codec, width: W, height: H, framerate: FPS, latencyMode: "quality", avc: { format: "avc" } }, extra);
        try {
          const r = await VideoEncoder.isConfigSupported(cfg);
          if (r.supported) return Object.assign({}, cfg, r.config);
        } catch (e) {}
      }
    }
    return null;
  }

  function blobToB64(blob) {
    return new Promise((res, rej) => {
      const fr = new FileReader();
      fr.onload = () => res(String(fr.result).split(",")[1] || "");
      fr.onerror = rej;
      fr.readAsDataURL(blob);
    });
  }

  async function render() {
    const cfg = await pickEncoder();
    if (!cfg) { setMsg(t("vErrEncoder")); return; }
    const path = await api("ChooseVideoFile", $("vidTitle").value);
    if (!path) return;
    cancel = false;
    tileErrors = tilesMissing = idleTimeouts = holesLeft = 0;
    Object.assign(perf, { wait: 0, compose: 0, encode: 0, n: 0, log: true });
    Object.assign(diag, { frames: 0, repaints: 0, logged: 0 });
    api("LogVideo", "gpu: " + gpuInfo());
    setUI("rendering");
    const t0 = performance.now();
    try {
      if ($("vidPhotos").checked) await loadPhotos();
      if (cancel) throw new Error("cancel");
      replan();
      const muxer = new Mp4Muxer.Muxer({
        target: new Mp4Muxer.ArrayBufferTarget(),
        video: { codec: "avc", width: W, height: H, frameRate: FPS },
        fastStart: "in-memory", firstTimestampBehavior: "offset",
      });
      let encErr = null;
      const enc = new VideoEncoder({ output: (chunk, meta) => muxer.addVideoChunk(chunk, meta), error: (e) => (encErr = e) });
      enc.configure(cfg);
      const total = plan.total;
      for (let f = 0; f < total; f++) {
        if (cancel) throw new Error("cancel");
        if (encErr) throw encErr;
        // a minimised window does not draw: wait until it is visible again
        while (document.hidden && !cancel) await new Promise((r) => setTimeout(r, 400));
        await drawFrame(f);
        const te = performance.now();
        const vf = new VideoFrame(out, { timestamp: Math.round((f * 1e6) / FPS), duration: Math.round(1e6 / FPS) });
        const opts = { keyFrame: f % (FPS * 2) === 0 };
        if (cfg.bitrateMode === "quantizer") opts.avc = { quantizer: QP };
        enc.encode(vf, opts);
        vf.close();
        while (enc.encodeQueueSize > 6) await new Promise((r) => setTimeout(r, 5));
        perf.encode += performance.now() - te;
        const pct = (f + 1) / total;
        const el = (performance.now() - t0) / 1000;
        const left = f > 10 ? Math.round((el / pct) * (1 - pct)) : null;
        $("vidBar").style.width = (pct * 100).toFixed(1) + "%";
        setMsg(left === null ? t("vRendering", { pct: Math.round(pct * 100) }) : t("vRenderingLeft", { pct: Math.round(pct * 100), m: Math.floor(left / 60), s: String(left % 60).padStart(2, "0") }));
      }
      await enc.flush();
      if (encErr) throw encErr;
      enc.close();
      muxer.finalize();
      const mbps = (muxer.target.buffer.byteLength * 8) / (total / FPS) / 1e6;
      api("LogVideo", `${cfg.codec} ${cfg.hardwareAcceleration} ${cfg.bitrateMode} ${mbps.toFixed(1)} Mbit/s, ${total} frames`);
      setMsg(t("vSaving"));
      const blob = new Blob([muxer.target.buffer], { type: "video/mp4" });
      const CH_ = 2 * 1024 * 1024;
      for (let o = 0; o < blob.size; o += CH_) {
        const err = await api("VideoWrite", path, await blobToB64(blob.slice(o, o + CH_)));
        if (err) throw new Error(err);
      }
      const err = await api("VideoFinish", path, total, (performance.now() - t0) / 1000);
      if (err) throw new Error(err);
      savedPath = path;
      api("LogVideo", `${tileErrors} tile errors, ${tilesMissing} still missing, ${idleTimeouts} load timeouts, ${diag.frames} frames with gaps at idle (${diag.repaints} repaints), ${holesLeft} frames with gaps left; per frame: wait ${Math.round(perf.wait / perf.n)} ms, compose ${Math.round(perf.compose / perf.n)} ms, encode ${Math.round(perf.encode / perf.n)} ms`);
      setUI("done");
      setMsg(t("vSaved", { path }));
    } catch (e) {
      api("VideoCancel", path);
      setUI("idle");
      if (String(e && e.message) === "cancel") setMsg(t("vCancelled"));
      else { setMsg(t("vFail", { err: (e && e.message) || e })); try { api("LogFrontend", "video: " + ((e && e.stack) || e)); } catch (x) {} }
    }
  }

  function close() {
    if (state === "rendering") { cancel = true; return; }
    $("vid").hidden = true;
    if (map) { map.remove(); map = null; }
    lastFrameInfo = null;
    setUI("idle");
  }

  // wiring
  $("vidGo").onclick = () => render();
  $("vidCancel").onclick = close;
  $("vidX").onclick = close;
  $("vidShow").onclick = () => api("RevealFile", savedPath);
  $("vidTitle").oninput = () => compose();
  $("vidSub").oninput = () => compose();
  $("vidPhotos").onchange = async () => { replan(); await drawFrame(Math.round(plan.fIntro * 0.15)); };
  $("vidImgLink").onclick = () => ctx.openImagery();

  // called after the imagery setting changed while the dialog is open
  async function imageryChanged() {
    if ($("vid").hidden || state === "rendering" || !D) return;
    D.imagery = await api("ImageryInfo");
    const keepTitle = $("vidTitle").value, keepSub = $("vidSub").value, keepPh = $("vidPhotos").checked;
    if (map) { map.remove(); map = null; }
    buildMap();
    try { await mapReady; } catch (e) { setMsg(t("vErrMap")); return; }
    $("vidTitle").value = keepTitle; $("vidSub").value = keepSub; $("vidPhotos").checked = keepPh;
    replan();
    await drawFrame(Math.round(plan.fIntro * 0.15));
  }

  window.__p2gVideo = { drawFrame, loadPhotos, compose, holes, perf, mapState, gpuInfo, map: () => map, plan: () => plan, stats: () => ({ tileErrors, tilesMissing }) }; // for tests

  // preview canvas
  $("vidPreview").appendChild(out);
  return { open, imageryChanged, isOpen: () => !$("vid").hidden, relabel: () => { if (plan && D) { updateInfo(); compose(); } setUI(state); } };
};
