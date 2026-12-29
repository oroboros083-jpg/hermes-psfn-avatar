/**
 * Plays baked ARDY Core-27 clips (clips/*.json) on a VRM or Holo-Rig humanoid.
 * Ported from /home/vega/Projects/psfn/avatar-demo/vrm-clip-player.js.
 */

import { Euler, MathUtils, Quaternion, Vector3, type Object3D } from 'three';
import { trackAt, type BoneBends } from './model-motions.ts';

/**
 * World-space coronal abduction (+Z/-Z) and forward clearance (-X) offsets so
 * SMPL/ARDY motion-capture clips clear anime VRM sleeves, dresses, and hair curls
 * instead of pressing elbows/forearms inward into the torso.
 */
const WORLD_ARM_CLEARANCE_OFFSETS: Readonly<Record<string, Quaternion>> = {
  leftShoulder: new Quaternion().setFromEuler(new Euler(0, 0, 0.05, 'XYZ')),
  rightShoulder: new Quaternion().setFromEuler(new Euler(0, 0, -0.05, 'XYZ')),
  leftUpperArm: new Quaternion().setFromEuler(new Euler(-0.06, 0, 0.22, 'XYZ')),
  rightUpperArm: new Quaternion().setFromEuler(new Euler(-0.06, 0, -0.22, 'XYZ')),
  leftLowerArm: new Quaternion().setFromEuler(new Euler(-0.10, 0, 0.26, 'XYZ')),
  rightLowerArm: new Quaternion().setFromEuler(new Euler(-0.10, 0, -0.26, 'XYZ')),
  leftHand: new Quaternion().setFromEuler(new Euler(-0.08, 0, 0.22, 'XYZ')),
  rightHand: new Quaternion().setFromEuler(new Euler(-0.08, 0, -0.22, 'XYZ')),
  leftThumbMetacarpal: new Quaternion().setFromEuler(new Euler(-0.08, 0, 0.22, 'XYZ')),
  rightThumbMetacarpal: new Quaternion().setFromEuler(new Euler(-0.08, 0, -0.22, 'XYZ')),
};

const LEFT = new Vector3(1, 0, 0);

export const BONE_MAP: Readonly<Record<string, string | null>> = {
  Hips: 'hips',
  Spine: 'spine',
  Spine1: 'chest',
  Spine2: 'upperChest',
  Spine3: null,
  Neck: 'neck',
  Head: 'head',
  RightShoulder: 'rightShoulder',
  RightArm: 'rightUpperArm',
  RightForeArm: 'rightLowerArm',
  RightHand: 'rightHand',
  RightHandEnd: null,
  RightHandThumb1: 'rightThumbMetacarpal',
  LeftShoulder: 'leftShoulder',
  LeftArm: 'leftUpperArm',
  LeftForeArm: 'leftLowerArm',
  LeftHand: 'leftHand',
  LeftHandEnd: null,
  LeftHandThumb1: 'leftThumbMetacarpal',
  RightUpLeg: 'rightUpperLeg',
  RightLeg: 'rightLowerLeg',
  RightFoot: 'rightFoot',
  RightToeBase: 'rightToes',
  LeftUpLeg: 'leftUpperLeg',
  LeftLeg: 'leftLowerLeg',
  LeftFoot: 'leftFoot',
  LeftToeBase: 'leftToes',
};

/** Bones only a model's own clip can move, parents first. */
const FINGER_BONES: readonly string[] = ['left', 'right'].flatMap((side) => [
  `${side}ThumbProximal`,
  `${side}ThumbDistal`,
  ...['Index', 'Middle', 'Ring', 'Little'].flatMap((finger) =>
    ['Proximal', 'Intermediate', 'Distal'].map((joint) => `${side}${finger}${joint}`),
  ),
]);

export interface BakedMotionClip {
  /** Made for the loaded model: its bones are VRM humanoid names, its root positions are offsets of the hips from rest in metres, and its arms need no clearance added. */
  readonly authored?: boolean;
  readonly bones: readonly string[];
  readonly frames: number;
  readonly fps: number;
  readonly restGlobalQuat: readonly (readonly number[])[];
  readonly rootPos: readonly (readonly number[])[];
  readonly globalQuat: readonly (readonly (readonly number[])[])[];
}

interface BoneMapEntry {
  readonly coreIdx: number;
  readonly vrmName: string;
  readonly node: Object3D;
  readonly coreRestInv: Quaternion;
  readonly vrmRestGlobal: Quaternion;
  /** The model's left in the bone's own frame, which is turned around on a VRM 0.x model. */
  readonly bendAxis: Vector3;
  /** The local pose of a bone the clip leaves out. It is written every frame, because the gaze turns the head on top of what is there. */
  readonly held: Quaternion | null;
}

export type ClipFetcher = (url: string) => Promise<BakedMotionClip>;

export class VrmClipPlayer {
  readonly getBoneNode: (vrmHumanoidName: string) => Object3D | null;
  readonly hipsRestPos: Vector3 | null;
  readonly fetchClip: ClipFetcher;
  clip: BakedMotionClip | null = null;
  url: string | null = null;
  playing = false;
  t = 0;
  completedLoops = 0;
  loop = true;
  /** Per-model multiplier for WORLD_ARM_CLEARANCE_OFFSETS (0 = raw clip arms, 1 = default spread). */
  armClearance = 1;
  /** How far the model tips its bones on top of a clip, by file name. */
  bends: ReadonlyMap<string, BoneBends> = new Map();

  private _maps: BoneMapEntry[] = [];
  private _q = new Quaternion();
  private _q2 = new Quaternion();
  private _q3 = new Quaternion();
  private _cache = new Map<string, Promise<BakedMotionClip>>();
  private _loadSequence = 0;
  private _coreRoot0 = new Vector3();
  /** The pose each bone was last given by a clip, without fade, bend or gaze, so that a later clip that holds it does not keep those. */
  private _posed = new Map<string, Quaternion>();
  private _fade: {
    duration: number;
    elapsed: number;
    poses: Map<Object3D, Quaternion>;
    root: Vector3 | undefined;
  } | null = null;
  private _rest = new Map<
    string,
    { node: Object3D; global: Quaternion; local: Quaternion }
  >();

  constructor(
    getBoneNode: (vrmHumanoidName: string) => Object3D | null,
    hipsRestPos: Vector3 | null,
    fetchClip?: ClipFetcher,
  ) {
    this.getBoneNode = getBoneNode;
    this.hipsRestPos = hipsRestPos ? hipsRestPos.clone() : null;
    this.fetchClip =
      fetchClip ??
      (async (url: string) => {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`clip fetch ${res.status}: ${url}`);
        return (await res.json()) as BakedMotionClip;
      });

    for (const name of [...Object.values(BONE_MAP), ...FINGER_BONES]) {
      if (!name) continue;
      const node = getBoneNode(name);
      if (node) {
        this._rest.set(name, {
          node,
          global: node.getWorldQuaternion(new Quaternion()),
          local: node.quaternion.clone(),
        });
      }
    }
  }

  async preload(url: string): Promise<BakedMotionClip> {
    if (!this._cache.has(url)) {
      this._cache.set(
        url,
        (async () => {
          const clip = await this.fetchClip(url);
          const validVectors = (
            rows: unknown,
            count: number,
            width: number,
          ): boolean =>
            Array.isArray(rows) &&
            rows.length === count &&
            rows.every(
              (row) =>
                Array.isArray(row) &&
                row.length === width &&
                row.every(Number.isFinite),
            );
          const n = clip?.bones?.length ?? 0;
          if (
            !n ||
            !Number.isInteger(clip.frames) ||
            clip.frames < 2 ||
            !(clip.fps > 0) ||
            !Number.isFinite(clip.fps) ||
            !validVectors(clip.restGlobalQuat, n, 4) ||
            !validVectors(clip.rootPos, clip.frames, 3) ||
            !Array.isArray(clip.globalQuat) ||
            clip.globalQuat.length !== clip.frames ||
            !clip.globalQuat.every((frame) => validVectors(frame, n, 4))
          ) {
            throw new Error(`Invalid motion clip: ${url}`);
          }
          return clip;
        })().catch((error) => {
          this._cache.delete(url);
          throw error;
        }),
      );
    }
    return this._cache.get(url)!;
  }

  cancelPendingLoad(): void {
    this._loadSequence++;
  }

  async load(url: string): Promise<this> {
    const sequence = ++this._loadSequence;
    const clip = await this.preload(url);
    if (sequence !== this._loadSequence) return this;
    this.clip = clip;
    this.url = url;
    this._maps = [];
    const tracks = new Map(clip.bones.map((bone, i) => [clip.authored ? bone : BONE_MAP[bone], i]));
    // In the order of _rest, parents first, because each bone is posed against its parent's world rotation.
    for (const [vrmName, rest] of this._rest) {
      const i = tracks.get(vrmName);
      const coreRest = i === undefined ? new Quaternion() : new Quaternion().fromArray(clip.restGlobalQuat[i]!).normalize();
      // Fingers go back to rest, since no stock clip would ever open a fist again.
      const last = FINGER_BONES.includes(vrmName) ? undefined : this._posed.get(vrmName);
      this._maps.push({
        coreIdx: i ?? -1,
        vrmName,
        node: rest.node,
        coreRestInv: coreRest.invert(),
        vrmRestGlobal: rest.global,
        bendAxis: LEFT.clone().applyQuaternion(rest.global.clone().invert()),
        held: i === undefined ? (last ?? rest.local).clone() : null,
      });
    }
    this._coreRoot0 = clip.authored ? new Vector3() : new Vector3().fromArray(clip.rootPos[0]!);
    this.t = 0;
    this.completedLoops = 0;
    return this;
  }

  play({ loop = true, fadeSeconds = 0 }: { loop?: boolean; fadeSeconds?: number } = {}): void {
    this.loop = loop;
    this.playing = true;
    this._fade =
      fadeSeconds > 0
        ? {
            duration: fadeSeconds,
            elapsed: 0,
            poses: new Map(this._maps.map((m) => [m.node, m.node.quaternion.clone()])),
            root: this.getBoneNode('hips')?.position.clone(),
          }
        : null;
  }

  stop(): void {
    this.playing = false;
  }

  get duration(): number {
    return this.clip ? this.clip.frames / this.clip.fps : 0;
  }

  update(dt: number): void {
    if (!this.playing || !this.clip) return;
    this.t += dt;
    const dur = this.duration;
    if (this.t >= dur) {
      if (this.loop) {
        this.completedLoops += Math.floor(this.t / dur);
        this.t %= dur;
      } else {
        this.t = dur;
        this.playing = false;
      }
    }
    const ft = this.t * this.clip.fps;
    const f0 = Math.min(Math.floor(ft), this.clip.frames - 1);
    const f1 = Math.min(f0 + 1, this.clip.frames - 1);
    const a = ft - f0;
    const tail = Math.min(0.4, dur / 3);
    const blend = this.loop ? MathUtils.smoothstep(this.t, dur - tail, dur) : 0;
    const fade = this._fade;
    if (fade) fade.elapsed += dt;
    const fadeWeight = fade ? MathUtils.smoothstep(fade.elapsed, 0, fade.duration) : 1;

    const bends = this.bends.get(this.url?.split('/').pop() ?? '');
    for (const m of this._maps) {
      if (m.held) {
        m.node.quaternion.copy(m.held);
      } else {
        const q0 = this._q.fromArray(this.clip.globalQuat[f0]![m.coreIdx]!).normalize();
        const q1 = this._q2.fromArray(this.clip.globalQuat[f1]![m.coreIdx]!).normalize();
        q0.slerp(q1, a);
        if (blend) {
          q0.slerp(q1.fromArray(this.clip.globalQuat[0]![m.coreIdx]!).normalize(), blend);
        }
        const targetGlobal = q0.clone().multiply(m.coreRestInv).multiply(m.vrmRestGlobal);
        const clearance = this.clip.authored ? undefined : WORLD_ARM_CLEARANCE_OFFSETS[m.vrmName];
        if (clearance && this.armClearance > 0) {
          targetGlobal.premultiply(
            this.armClearance === 1 ? clearance : this._q3.identity().slerp(clearance, this.armClearance),
          );
        }
        const parentGlobal = m.node.parent
          ? m.node.parent.getWorldQuaternion(new Quaternion())
          : new Quaternion();
        m.node.quaternion.copy(parentGlobal.clone().invert().multiply(targetGlobal));
      }
      this._posed.set(m.vrmName, m.node.quaternion.clone());
      const bend = bends?.get(m.vrmName);
      if (bend) {
        const degrees = MathUtils.lerp(trackAt(bend, this.t), trackAt(bend, 0), blend);
        m.node.quaternion.multiply(this._q3.setFromAxisAngle(m.bendAxis, MathUtils.degToRad(degrees)));
      }
      m.node.updateMatrixWorld(true);
    }

    if (this.hipsRestPos) {
      const hips = this._maps.find((m) => m.vrmName === 'hips');
      if (hips) {
        const r0 = new Vector3().fromArray(this.clip.rootPos[f0]!);
        const r1 = new Vector3().fromArray(this.clip.rootPos[f1]!);
        const start = new Vector3().fromArray(this.clip.rootPos[0]!);
        r0.lerp(r1, a).lerp(start, blend).sub(this._coreRoot0);
        const scale = this._coreRoot0.y > 1e-4 ? this.hipsRestPos.y / this._coreRoot0.y : 1;
        hips.node.position.copy(this.hipsRestPos).addScaledVector(r0, scale);
        if (fade?.root) {
          hips.node.position.lerpVectors(fade.root, hips.node.position, fadeWeight);
        }
      }
    }

    if (fade) {
      for (const m of this._maps) {
        const prev = fade.poses.get(m.node);
        if (prev) {
          this._q.copy(m.node.quaternion);
          m.node.quaternion.slerpQuaternions(prev, this._q, fadeWeight);
        }
      }
    }
    if (fadeWeight === 1) this._fade = null;
  }
}
