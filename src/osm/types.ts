// Contract of the OpenStreetMap import, shared by the pipeline and the import dialog.
import type { NetData } from '../network';

export type Detail = 'main' | 'all';

/** OSM `highway` values imported at each detail level (each also with its `_link` variant). */
export const ROAD_CLASSES: Record<Detail, string[]> = {
  main: ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'],
  all: ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential'],
};

export interface ImportParams {
  lat: number;
  lon: number;
  /** Radius of the imported circle, meters (the dialog offers 300–1000). */
  radius: number;
  /** 'main': trunk…tertiary (+ links); 'all': also unclassified and residential streets. */
  detail: Detail;
}

export type ImportStage = 'fetch' | 'convert' | 'done';
export type ImportProgress = (stage: ImportStage, message: string) => void;

export interface ImportStats {
  ways: number;
  roads: number;
  junctions: number;
  signals: number;
  roundabouts: number;
  crosswalks: number;
  gateways: number;
}

export interface ImportResult {
  data: NetData;
  stats: ImportStats;
}

/** Raw Overpass JSON (`out body`): ways with node refs and nodes with coordinates. */
export interface OsmNode { type: 'node'; id: number; lat: number; lon: number; tags?: Record<string, string> }
export interface OsmWay { type: 'way'; id: number; nodes: number[]; tags?: Record<string, string> }
export interface OsmData { elements: (OsmNode | OsmWay)[] }

export class ImportError extends Error {
  constructor(message: string, public kind: 'network' | 'busy' | 'empty' | 'convert') {
    super(message);
  }
}
