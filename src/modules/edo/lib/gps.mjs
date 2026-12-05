// GPS-лог рейса из telemetry_events: CSV и GeoJSON. Без user_id и прочих ПДн —
// только время, координаты, точность, тип события и хэши фото.
import { iso } from './util.mjs';

const PAYLOAD_ALLOW = ['zone', 'kind', 'speed_kmh', 'status', 'geofence', 'photo_kind'];

export function normalizeTelemetry(rows = []) {
  return rows
    .map((r) => {
      const p = r.payload && typeof r.payload === 'object' ? r.payload : {};
      const extra = {};
      for (const k of PAYLOAD_ALLOW) if (p[k] !== undefined && typeof p[k] !== 'object') extra[k] = p[k];
      return {
        captured_at: iso(r.captured_at ?? r.ts ?? r.recorded_at),
        received_at: iso(r.received_at),
        type: r.type || 'gps',
        lat: r.lat === null || r.lat === undefined ? null : Number(r.lat),
        lon: r.lon === null || r.lon === undefined ? null : Number(r.lon),
        accuracy_m: r.accuracy_m === null || r.accuracy_m === undefined ? null : Number(r.accuracy_m),
        delayed: r.delayed === undefined ? (r.received_at && r.captured_at ? new Date(r.received_at) - new Date(r.captured_at) > 60e3 : false) : !!r.delayed,
        sha256: r.sha256 || null,
        ...extra,
      };
    })
    .filter((r) => r.captured_at)
    .sort((a, b) => (a.captured_at < b.captured_at ? -1 : a.captured_at > b.captured_at ? 1 : 0));
}

const csvCell = (v) => {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return /[",;\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function telemetryCsv(events) {
  const head = ['captured_at_utc', 'received_at_utc', 'type', 'lat', 'lon', 'accuracy_m', 'delayed_upload', 'zone', 'kind', 'sha256'];
  const lines = [head.join(',')];
  for (const e of events) {
    lines.push([e.captured_at, e.received_at, e.type, e.lat, e.lon, e.accuracy_m, e.delayed ? 1 : 0, e.zone ?? e.geofence ?? '', e.kind ?? e.photo_kind ?? '', e.sha256].map(csvCell).join(','));
  }
  return `${lines.join('\n')}\n`;
}

export function telemetryGeoJson(events, order = {}) {
  const pts = events.filter((e) => Number.isFinite(e.lat) && Number.isFinite(e.lon));
  const track = pts.filter((e) => e.type === 'gps');
  const features = [];
  if (track.length) {
    features.push({
      type: 'Feature',
      properties: { kind: 'track', order_id: order.id || null, points: track.length, from: track[0].captured_at, to: track[track.length - 1].captured_at },
      geometry: { type: 'LineString', coordinates: track.map((e) => [e.lon, e.lat]) },
    });
  }
  for (const e of pts.filter((x) => x.type !== 'gps')) {
    features.push({
      type: 'Feature',
      properties: { kind: e.type, captured_at: e.captured_at, zone: e.zone ?? e.geofence ?? null, sha256: e.sha256 },
      geometry: { type: 'Point', coordinates: [e.lon, e.lat] },
    });
  }
  return { type: 'FeatureCollection', name: `order-${order.number || order.id || ''}-gps`, features };
}
