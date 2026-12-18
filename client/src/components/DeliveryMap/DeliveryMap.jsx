import React, { useEffect, useRef, useState, useCallback } from "react";
import * as maplibregl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import "./DeliveryMap.css";
import { fetchRouteWithETA } from "../../utils/routing";
import { geocodeAddress, haversineDistanceKm } from "../../utils/geocode";

// ── Feasto Primary Kitchen: Hill Road, Bandra West, Mumbai ───────────────────
const BANDRA_KITCHEN = {
  coords: [72.8296, 19.0544],
  name: "Feasto Kitchen, Bandra",
};

// Fallback delivery point if both geocoding and geolocation fail
const FALLBACK = {
  coords: [72.8347, 19.1136],
  label: "Andheri West, Mumbai (Demo)",
};

const DELIVERY_WINDOW_MS = 35000;

// Animated dash frames for the remaining-leg line
const DASH_SEQ = [
  [0, 4, 3], [0.5, 4, 2.5], [1, 4, 2], [1.5, 4, 1.5],
  [2, 4, 1], [2.5, 4, 0.5], [3, 4, 0], [0, 0.5, 3, 3.5],
  [0, 1, 3, 3], [0, 1.5, 3, 2.5], [0, 2, 3, 2],
  [0, 2.5, 3, 1.5], [0, 3, 3, 1], [0, 3.5, 3, 0.5], [0, 4, 3, 0],
];

// ── Geometry & Layer helpers ──────────────────────────────────────────────────
function resolveKitchenForCustomer(custCoords, address) {
  const distToBandra = haversineDistanceKm(BANDRA_KITCHEN.coords, custCoords);
  if (distToBandra <= 25) {
    return BANDRA_KITCHEN;
  }
  const cityLabel = address?.city ? `Feasto Kitchen, ${address.city}` : "Feasto Local Kitchen";
  return {
    coords: [custCoords[0] - 0.018, custCoords[1] - 0.015],
    name: cityLabel,
  };
}

function sliceRouteByProgress(routeCoords, progress) {
  if (!routeCoords || routeCoords.length === 0) {
    return { riderPt: [0, 0], doneCoords: [], remainingCoords: [] };
  }
  if (routeCoords.length === 1 || progress <= 0) {
    return {
      riderPt: routeCoords[0],
      doneCoords: [routeCoords[0], routeCoords[0]],
      remainingCoords: routeCoords,
    };
  }
  if (progress >= 1) {
    const end = routeCoords[routeCoords.length - 1];
    return {
      riderPt: end,
      doneCoords: routeCoords,
      remainingCoords: [end, end],
    };
  }

  const segLens = [];
  let totalLen = 0;
  for (let i = 0; i < routeCoords.length - 1; i++) {
    const d = haversineDistanceKm(routeCoords[i], routeCoords[i + 1]);
    segLens.push(d);
    totalLen += d;
  }

  if (totalLen === 0) {
    return {
      riderPt: routeCoords[0],
      doneCoords: routeCoords,
      remainingCoords: routeCoords,
    };
  }

  const targetLen = totalLen * progress;
  let acc = 0;
  for (let i = 0; i < segLens.length; i++) {
    const segLen = segLens[i];
    if (acc + segLen >= targetLen) {
      const ratio = segLen > 0 ? (targetLen - acc) / segLen : 0;
      const a = routeCoords[i];
      const b = routeCoords[i + 1];
      const interp = [
        a[0] + (b[0] - a[0]) * ratio,
        a[1] + (b[1] - a[1]) * ratio,
      ];
      return {
        riderPt: interp,
        doneCoords: [...routeCoords.slice(0, i + 1), interp],
        remainingCoords: [interp, ...routeCoords.slice(i + 1)],
      };
    }
    acc += segLen;
  }

  const end = routeCoords[routeCoords.length - 1];
  return {
    riderPt: end,
    doneCoords: routeCoords,
    remainingCoords: [end, end],
  };
}

function toLineGeoJson(coords) {
  return {
    type: "Feature",
    geometry: { type: "LineString", coordinates: coords },
  };
}

function upsertLineLayer(map, id, geojson, isDashed) {
  const existing = map.getSource(id);
  if (existing) {
    existing.setData(geojson);
    return;
  }
  map.addSource(id, { type: "geojson", data: geojson });
  if (isDashed) {
    map.addLayer({
      id: id + "-bg", type: "line", source: id,
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": "#c8b4ab", "line-width": 5, "line-opacity": 0.3 },
    });
    map.addLayer({
      id, type: "line", source: id,
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": "#ff5a3d", "line-width": 4,
        "line-opacity": 0.85, "line-dasharray": DASH_SEQ[0],
      },
    });
  } else {
    map.addLayer({
      id: id + "-glow", type: "line", source: id,
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": "#ff5a3d", "line-width": 14, "line-opacity": 0.14, "line-blur": 8 },
    });
    map.addLayer({
      id, type: "line", source: id,
      layout: { "line-join": "round", "line-cap": "round" },
      paint: { "line-color": "#ff5a3d", "line-width": 5, "line-opacity": 0.95 },
    });
  }
}

function mkMarkerEl(emoji, label, cls) {
  const el = document.createElement("div");
  el.className = `dm-marker dm-marker--${cls}`;
  el.innerHTML = `
    <div class="dm-marker__bubble"><span class="dm-marker__emoji">${emoji}</span></div>
    <div class="dm-marker__label">${label}</div>`;
  return el;
}

// ── Browser geolocation (retries without highAccuracy on non-denial failures) ─
function getLocation() {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(null);
    const attempt = (hq) =>
      navigator.geolocation.getCurrentPosition(
        (p) => resolve([p.coords.longitude, p.coords.latitude]),
        (e) => (e.code === 1 || !hq) ? resolve(null) : attempt(false),
        { timeout: 10000, maximumAge: 0, enableHighAccuracy: hq }
      );
    attempt(true);
  });
}

// ─────────────────────────────────────────────────────────────────────────────
export default function DeliveryMap({ order, statusIndex }) {
  const mapContainer = useRef(null);
  const mapRef = useRef(null);
  const staticMarkersRef = useRef([]);
  const riderMarkerRef = useRef(null);
  const rafRef = useRef(null);
  const dashIdx = useRef(0);

  const [mapReady, setMapReady] = useState(false);
  const [phase, setPhase] = useState("loading"); // requesting | loading | done
  const [locData, setLocData] = useState(null);  // { coords, label, source }
  const [routeData, setRouteData] = useState(null); // { kitchen, coords, totalDistanceKm, totalEtaMin }
  const [liveProgress, setLiveProgress] = useState(0);

  const orderId = order._id;
  const riderName = order.riderName || "";
  const outForDeliveryAt = order.outForDeliveryAt || order.riderUpdatedAt || null;
  const addressKey = JSON.stringify(order.address || {});

  // ── Animate dashes on remaining-leg layer ──────────────────────────────────
  const animateDash = useCallback((map, layerId) => {
    cancelAnimationFrame(rafRef.current);
    const tick = (ts) => {
      const i = Math.floor(ts / 60) % DASH_SEQ.length;
      if (i !== dashIdx.current) {
        dashIdx.current = i;
        try {
          if (map.getLayer(layerId)) {
            map.setPaintProperty(layerId, "line-dasharray", DASH_SEQ[i]);
          }
        } catch (_) { /* map destroyed */ }
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current = requestAnimationFrame(tick);
  }, []);

  // ── Mount MapLibre ─────────────────────────────────────────────────────────
  useEffect(() => {
    if (mapRef.current) return;

    const map = new maplibregl.Map({
      container: mapContainer.current,
      style: "https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json",
      center: BANDRA_KITCHEN.coords,
      zoom: 13,
      minZoom: 10,
      maxZoom: 18,
      attributionControl: false,
      pitchWithRotate: false,
    });

    map.addControl(new maplibregl.AttributionControl({ compact: true }), "bottom-right");
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), "top-right");

    map.on("load", () => {
      mapRef.current = map;
      setMapReady(true);
    });

    return () => {
      cancelAnimationFrame(rafRef.current);
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // ── Geocode customer's provided order.address automatically ──────────────────
  useEffect(() => {
    let cancelled = false;
    const resolveAddress = async () => {
      setPhase("loading");
      const coords = await geocodeAddress(order.address, order.address?.country || "India");
      if (cancelled) return;
      if (coords) {
        const labelParts = [order.address?.street, order.address?.city].filter(Boolean);
        setLocData({
          coords,
          label: labelParts.join(", ") || "Delivery Address",
          source: "address",
        });
      } else {
        setLocData({
          coords: FALLBACK.coords,
          label: FALLBACK.label,
          source: "fallback",
        });
      }
    };
    resolveAddress();
    return () => { cancelled = true; };
  }, [orderId, addressKey]);

  // ── Optional GPS override button handler ───────────────────────────────────
  const handleShareGps = useCallback(async () => {
    setPhase("requesting");
    const coords = await getLocation();
    if (coords) {
      setLocData({ coords, label: "Your GPS Location", source: "gps" });
    }
    setPhase("loading");
  }, []);

  // ── Fetch full route once map and customer address coords are ready ────────
  useEffect(() => {
    if (!mapReady || !locData || !mapRef.current) return;
    let cancelled = false;

    const map = mapRef.current;
    const custCoords = locData.coords;
    const kitchen = resolveKitchenForCustomer(custCoords, order.address);

    staticMarkersRef.current.forEach((m) => m.remove());
    staticMarkersRef.current = [];

    const mKitchen = new maplibregl.Marker({
      element: mkMarkerEl("🍴", kitchen.name, "restaurant"),
      anchor: "bottom",
    }).setLngLat(kitchen.coords).addTo(map);

    const mCustomer = new maplibregl.Marker({
      element: mkMarkerEl("📍", locData.label, "customer"),
      anchor: "bottom",
    }).setLngLat(custCoords).addTo(map);

    staticMarkersRef.current = [mKitchen, mCustomer];

    const loadRoute = async () => {
      const res = await fetchRouteWithETA(kitchen.coords, custCoords);
      if (cancelled || !mapRef.current) return;

      const coords = res.geometry?.coordinates?.length
        ? res.geometry.coordinates
        : [kitchen.coords, custCoords];

      setRouteData({
        kitchen,
        coords,
        totalDistanceKm: res.eta.distanceKm,
        totalEtaMin: res.eta.etaMinutes,
      });

      const bounds = new maplibregl.LngLatBounds();
      coords.forEach((c) => bounds.extend(c));
      map.fitBounds(bounds, {
        padding: { top: 75, bottom: 135, left: 60, right: 60 },
        minZoom: 11,
        maxZoom: 16,
        duration: 1200,
      });

      animateDash(map, "seg-left");
      setPhase("done");
    };

    loadRoute();
    return () => { cancelled = true; };
  }, [mapReady, locData, animateDash]);

  // ── Track live delivery progress (0 at Kitchen -> 0..1 in transit -> 1 Delivered)
  useEffect(() => {
    if (statusIndex >= 3) {
      setLiveProgress(1);
      return;
    }
    if (statusIndex < 2) {
      setLiveProgress(0);
      return;
    }

    const computeProgress = () => {
      const startMs = outForDeliveryAt ? new Date(outForDeliveryAt).getTime() : Date.now();
      const elapsed = Math.max(0, Date.now() - startMs);
      return Math.min(0.96, Math.max(0.06, elapsed / DELIVERY_WINDOW_MS));
    };

    setLiveProgress(computeProgress());
    const timer = setInterval(() => {
      setLiveProgress(computeProgress());
    }, 500);

    return () => clearInterval(timer);
  }, [statusIndex, outForDeliveryAt]);

  // ── Update rider marker + completed/remaining route layers on progress/status
  useEffect(() => {
    if (!mapReady || !routeData || !mapRef.current) return;

    const map = mapRef.current;
    const { riderPt, doneCoords, remainingCoords } = sliceRouteByProgress(
      routeData.coords,
      liveProgress
    );

    upsertLineLayer(map, "seg-done", toLineGeoJson(doneCoords), false);
    upsertLineLayer(map, "seg-left", toLineGeoJson(remainingCoords), true);

    if (riderMarkerRef.current) {
      riderMarkerRef.current.remove();
      riderMarkerRef.current = null;
    }

    let markerCoords = riderPt;
    let emoji = "🛵";
    let label = riderName || "Your Rider";

    if (statusIndex < 2) {
      label = riderName ? `${riderName} (At Kitchen)` : "At Kitchen";
    } else if (statusIndex >= 3) {
      emoji = "✅";
      label = riderName ? `${riderName} • Delivered` : "Rider Delivered";
      // Slight offset so both Customer Address pin and Delivered Rider pin stay readable
      markerCoords = [riderPt[0] + 0.00035, riderPt[1] + 0.0002];
    }

    riderMarkerRef.current = new maplibregl.Marker({
      element: mkMarkerEl(emoji, label, "rider"),
      anchor: "bottom",
    }).setLngLat(markerCoords).addTo(map);
  }, [mapReady, routeData, liveProgress, statusIndex, riderName]);

  const totalKm = routeData?.totalDistanceKm ?? 0;
  const coveredKm = Math.round(totalKm * liveProgress * 10) / 10;
  const remainingKm = Math.max(0, Math.round((totalKm - coveredKm) * 10) / 10);
  const remainingEta = statusIndex === 2
    ? Math.max(1, Math.ceil((routeData?.totalEtaMin || 10) * (1 - liveProgress)))
    : (routeData?.totalEtaMin || 10);

  // ─────────────────────────────────────────────────────────────────────────
  return (
    <div className="dm-wrapper">

      {/* Optional button to switch to live browser GPS if user prefers */}
      {phase === "done" && locData?.source !== "gps" && (
        <button
          onClick={handleShareGps}
          style={{
            position: 'absolute', top: 10, right: 10, zIndex: 30,
            background: 'white', border: 'none', padding: '8px 12px',
            borderRadius: '20px', fontSize: '12px', fontWeight: 'bold',
            boxShadow: '0 2px 8px rgba(0,0,0,0.15)', cursor: 'pointer',
            display: 'flex', alignItems: 'center', gap: '6px'
          }}
        >
          <span>📍</span> Use My GPS Location
        </button>
      )}

      {/* Loading overlays */}
      {(phase === "requesting" || phase === "loading") && (
        <div className="dm-overlay">
          <div className="dm-spinner" />
          <span>
            {phase === "requesting"
              ? "Waiting for location permission…"
              : `Locating ${order.address?.city || "delivery address"} & plotting route…`}
          </span>
        </div>
      )}

      {/* Map canvas — always mounted */}
      <div
        ref={mapContainer}
        className="dm-map"
        style={{ visibility: phase === "requesting" ? "hidden" : "visible" }}
      />

      {/* Info panel */}
      {routeData && phase === "done" && (
        <div className="dm-info-panel">
          {statusIndex >= 3 ? (
            <div className="dm-info-delivered">
              <span className="dm-info-delivered__icon">✅</span>
              <div>
                <p className="dm-info-delivered__title">
                  {riderName ? `${riderName} delivered your order!` : "Rider Delivered Your Order!"}
                </p>
                <p className="dm-info-delivered__sub">
                  Covered {totalKm} km to {locData?.label} • Enjoy your meal 🎉
                </p>
              </div>
            </div>
          ) : statusIndex === 2 ? (
            <>
              <div className="dm-info-chip dm-info-chip--dist">
                <span className="dm-info-chip__icon">🛵</span>
                <div>
                  <p className="dm-info-chip__value">{coveredKm} / {totalKm} km</p>
                  <p className="dm-info-chip__label">Distance covered</p>
                </div>
              </div>
              <div className="dm-info-divider" />
              <div className="dm-info-chip dm-info-chip--eta">
                <span className="dm-info-chip__icon">⏱️</span>
                <div>
                  <p className="dm-info-chip__value">{remainingKm} km (~{remainingEta} min)</p>
                  <p className="dm-info-chip__label">Remaining to door</p>
                </div>
              </div>
              <div className="dm-info-divider" />
              <div className="dm-info-live">
                <span className="dm-info-live__dot" />
                <span className="dm-info-live__text">OUT FOR DELIVERY</span>
              </div>
            </>
          ) : (
            <>
              <div className="dm-info-chip dm-info-chip--eta">
                <span className="dm-info-chip__icon">⏱️</span>
                <div>
                  <p className="dm-info-chip__value">~{routeData.totalEtaMin} min</p>
                  <p className="dm-info-chip__label">Estimated delivery</p>
                </div>
              </div>
              <div className="dm-info-divider" />
              <div className="dm-info-chip dm-info-chip--dist">
                <span className="dm-info-chip__icon">📍</span>
                <div>
                  <p className="dm-info-chip__value">{totalKm} km</p>
                  <p className="dm-info-chip__label">Route distance</p>
                </div>
              </div>
              <div className="dm-info-divider" />
              <div className="dm-info-live">
                <span className="dm-info-live__dot" />
                <span className="dm-info-live__text">PREPARING</span>
              </div>
            </>
          )}
          <div className="dm-info-legend">
            {locData?.source === "fallback" && (
              <span className="dm-info-fallback">📌 {FALLBACK.label}</span>
            )}
            <span className="dm-legend-dot dm-legend-dot--done" />
            <span>Covered</span>
            <span className="dm-legend-dot dm-legend-dot--remaining" />
            <span>Remaining</span>
          </div>
        </div>
      )}
    </div>
  );
}
