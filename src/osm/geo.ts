// Geographic projection shared by the OSM import and the map underlay.
// Local coordinates are Web Mercator scaled by cos(lat0), in meters, origin at (lat0, lon0), y down.
// Being a linear transform of Web Mercator, slippy-map tiles map onto the world with no distortion.

export interface GeoRef { lat: number; lon: number }

const R = 6378137;
const rad = (d: number) => (d * Math.PI) / 180;
const merc = (latRad: number) => Math.log(Math.tan(Math.PI / 4 + latRad / 2));

export class Projection {
  private k: number;
  private lon0: number;
  private m0: number;

  constructor(public ref: GeoRef) {
    this.k = R * Math.cos(rad(ref.lat));
    this.lon0 = rad(ref.lon);
    this.m0 = merc(rad(ref.lat));
  }

  toXY(lat: number, lon: number): { x: number; y: number } {
    return { x: this.k * (rad(lon) - this.lon0), y: -this.k * (merc(rad(lat)) - this.m0) };
  }

  toLatLon(x: number, y: number): GeoRef {
    const lon = x / this.k + this.lon0;
    const m = -y / this.k + this.m0;
    const lat = 2 * Math.atan(Math.exp(m)) - Math.PI / 2;
    return { lat: (lat * 180) / Math.PI, lon: (lon * 180) / Math.PI };
  }

  /** World meters covered by one slippy-map tile at zoom z. */
  tileSize(z: number): number {
    return (this.k * 2 * Math.PI) / 2 ** z;
  }

  /** World position of the top-left corner of tile (tx, ty) at zoom z (fractional indices allowed). */
  tileCorner(tx: number, ty: number, z: number): { x: number; y: number } {
    const n = 2 ** z;
    const lon = (tx / n) * 2 * Math.PI - Math.PI;
    const m = Math.PI * (1 - (2 * ty) / n);
    return { x: this.k * (lon - this.lon0), y: -this.k * (m - this.m0) };
  }

  /** Fractional tile indices of a world position at zoom z. */
  worldToTile(x: number, y: number, z: number): { tx: number; ty: number } {
    const n = 2 ** z;
    const lon = x / this.k + this.lon0;
    const m = -y / this.k + this.m0;
    return { tx: ((lon + Math.PI) / (2 * Math.PI)) * n, ty: ((1 - m / Math.PI) / 2) * n };
  }
}

/** Great-circle distance in meters. */
export function haversine(a: GeoRef, b: GeoRef): number {
  const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.sqrt(h));
}
