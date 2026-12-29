/**
 * Clips a model brings with it, in the glTF root extras as `psfnMotions` (schema psfn.model-motions/1), keyed by the file name of the stock clip they replace. They name VRM humanoid bones.
 * `faces` gives what the face does during a clip, by file name: [second, weight] points by expression name. Next to a clip's own mood it adds to that mood.
 * `bends` tips a bone further forward than a clip does, for a body the clip does not fit: [second, degrees] points by file name and VRM humanoid bone. Negative degrees lift it.
 * Models without the block keep the stock clips and a still face. The format's other parts (`carry`, `face`, `gaze`, `endsMood`) are not played here.
 */

import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { isRecord } from './load-avatar.ts';
import type { BakedMotionClip } from './vrm-clip-player.ts';

type Track = readonly (readonly [number, number])[];
export type FaceTracks = ReadonlyMap<string, Track>;
export type BoneBends = ReadonlyMap<string, Track>;

export interface ModelMotions {
  readonly clips: ReadonlyMap<string, BakedMotionClip>;
  readonly faces: ReadonlyMap<string, FaceTracks>;
  readonly bends: ReadonlyMap<string, BoneBends>;
}

const NONE: ModelMotions = { clips: new Map(), faces: new Map(), bends: new Map() };

/** Rotations are stored as base64 little-endian int16, frame by frame, bone by bone, xyzw over 32767. */
function unpackQuats(packed: string, frames: number, bones: number): number[][][] {
  const raw = Uint8Array.from(atob(packed), (c) => c.charCodeAt(0));
  if (raw.byteLength !== frames * bones * 8) throw new Error('Model motion: rotation data has the wrong length');
  const view = new DataView(raw.buffer);
  return Array.from({ length: frames }, (_, f) =>
    Array.from({ length: bones }, (_, b) =>
      [0, 1, 2, 3].map((k) => view.getInt16((f * bones + b) * 8 + k * 2, true) / 32767),
    ),
  );
}

/** The value of a track at a moment, eased from point to point. */
export function trackAt(track: Track, t: number): number {
  const next = track.findIndex(([at]) => at > t);
  if (next === 0) return track[0]![1];
  if (next < 0) return track[track.length - 1]![1];
  const [from, a] = track[next - 1]!;
  const [to, b] = track[next]!;
  const k = (t - from) / (to - from);
  return a + (b - a) * k * k * (3 - 2 * k);
}

function readTracks(raw: unknown): ReadonlyMap<string, Track> {
  const tracks = Object.entries(isRecord(raw) ? raw : {}) as [string, [number, number][]][];
  for (const [name, track] of tracks) {
    const valid =
      Array.isArray(track) &&
      track.length > 0 &&
      track.every((p, i) => Array.isArray(p) && p.length === 2 && p.every(Number.isFinite) && (i === 0 || p[0] > track[i - 1]![0]));
    if (!valid) throw new Error(`Model motion: invalid track ${name}`);
  }
  return new Map(tracks);
}

function readClip(raw: unknown): BakedMotionClip {
  if (!isRecord(raw) || !Array.isArray(raw.bones) || typeof raw.quats !== 'string') {
    throw new Error('Model motion: invalid clip');
  }
  const frames = Number(raw.frames);
  const fps = Number(raw.fps);
  const rootPos = raw.rootPos;
  // Checked here, where a bad block falls back to the stock clips: the clip player would refuse the clip and leave the model without any motion.
  const valid =
    raw.bones.length > 0 &&
    Number.isInteger(frames) &&
    frames >= 2 &&
    Number.isFinite(fps) &&
    fps > 0 &&
    Array.isArray(rootPos) &&
    rootPos.length === frames &&
    rootPos.every((p) => Array.isArray(p) && p.length === 3 && p.every(Number.isFinite));
  if (!valid) throw new Error('Model motion: invalid clip');
  const bones = raw.bones.map(String);
  return {
    authored: true,
    fps,
    frames,
    bones,
    restGlobalQuat: bones.map(() => [0, 0, 0, 1]),
    rootPos: rootPos as number[][],
    globalQuat: unpackQuats(raw.quats, frames, bones.length),
  };
}

export function parseModelMotions(extras: unknown): ModelMotions {
  const data = isRecord(extras) && isRecord(extras.psfnMotions) ? extras.psfnMotions : null;
  if (!data) return NONE;
  if (data.schema !== 'psfn.model-motions/1') throw new Error('Unsupported model motion data');
  return {
    clips: new Map(Object.entries(isRecord(data.clips) ? data.clips : {}).map(([file, raw]) => [file, readClip(raw)])),
    faces: new Map(Object.entries(isRecord(data.faces) ? data.faces : {}).map(([file, raw]) => [file, readTracks(raw)])),
    bends: new Map(Object.entries(isRecord(data.bends) ? data.bends : {}).map(([file, raw]) => [file, readTracks(raw)])),
  };
}

export function readModelMotions(gltf: GLTF): ModelMotions {
  const json: unknown = isRecord(gltf.parser) ? gltf.parser.json : null;
  try {
    return parseModelMotions(isRecord(json) ? json.extras : null);
  } catch (error) {
    console.warn('Model motions ignored:', error);
    return NONE;
  }
}
