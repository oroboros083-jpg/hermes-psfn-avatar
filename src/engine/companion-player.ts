/**
 * Browser runtime for the VRM + ARDY companion lane: behavior selection,
 * crossfade transitions, 27 clip-timed mood expression envelopes, and
 * speech-driven mouth motion.
 * Ported from /home/vega/Projects/psfn/avatar-demo/companion-player.js.
 */

import { trackAt, type FaceTracks } from './model-motions.ts';
import type { VrmClipPlayer } from './vrm-clip-player.ts';

export interface ExpressionAdapter {
  getValue?(name: string): number | null | undefined;
  setValue(name: string, value: number): void;
  resetValues?(): void;
}

export interface AudioClockAdapter {
  speechTime: number | null;
  speechLevel: number;
}

export interface ClipManifestEntry {
  readonly name: string;
  readonly url: string;
  readonly state: 'Idle' | 'Talking' | 'Thinking' | 'Listening' | 'Reaction' | 'Mood' | string;
  readonly expression: string;
  readonly loop?: boolean;
  readonly tags?: readonly string[];
  readonly sourceId?: string;
}

/** Seconds a mood takes to appear on the face, and to leave it. */
const MOOD_ATTACK_SEC = 0.4;
const MOOD_RELEASE_SEC = 0.5;
/** Seconds a mood stays on the face after the last word, so it does not vanish mid-thought. */
const MOOD_LINGER_SEC = 1.2;

function ease(value: number): number {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

interface MoodOverlay {
  base: number;
  weight: number;
  release: { from: number; elapsed: number } | null;
}

/**
 * Curated 55-second Thinking choreography sequence:
 * alternates hand-to-chin / temple / weighing-idea gestures with long, calm 8-second
 * Idle and Listening stances so long tool-use or reasoning runs never repeat a short clip in a loop.
 */
const THINKING_ROTATION_FILES: readonly string[] = [
  'Curiosity_Mood_02.json', // 4.2s — hand to chin / face pondering
  'Neutral_Idle_01.json', // 8.0s — calm relaxed breathing stance
  'Neutral_Listening_03.json', // 8.0s — calm posture with gentle thoughtful nods
  'Neutral_Thinking_04.json', // 3.0s — weighing an idea
  'Neutral_Idle_01.json', // 8.0s — calm relaxed breathing stance
  'Nod_Reaction_01.json', // 5.0s — thoughtful head tilt & nod
  'Neutral_Listening_01.json', // 8.0s — quiet attentive stance
  'Realization_Mood_01.json', // 3.2s — hand to temple ("considering / aha")
  'Neutral_Idle_01.json', // 8.0s — calm relaxed breathing stance
];

/**
 * Calm Idle rotation with occasional subtle listening/breathing variation between long relaxed stretches.
 */
const IDLE_ROTATION_FILES: readonly string[] = [
  'Neutral_Idle_01.json',
  'Neutral_Idle_01.json',
  'Neutral_Listening_03.json',
  'Neutral_Idle_01.json',
  'Relief_Mood_01.json',
];

export class CompanionPlayer {
  readonly body: VrmClipPlayer;
  readonly expressions: ExpressionAdapter | null;
  readonly audio: AudioClockAdapter;
  readonly onState?: (state: string, detail?: string) => void;
  readonly log?: (msg: string, level?: string) => void;
  readonly onExpression?: (name: string, value: number) => void;

  mode: 'auto' | 'preview' | 'stream' | string = 'auto';
  state: string | null = null;
  level = 0;
  library: ClipManifestEntry[] = [];
  ready = false;
  sequence = 0;
  variantByState = new Map<string, number>();
  selecting = false;
  previewLoading = false;
  moodOverlays = new Map<string, MoodOverlay>();
  /** `left` never runs out while somebody speaks, so a mood lasts as long as the reply it belongs to. */
  activeMood: { name: string; from: number; elapsed: number; left: number } | null = null;
  private lastMood: string | null = null;
  /** What the model does with its face during a clip, by file name. */
  clipFaces: ReadonlyMap<string, FaceTracks> = new Map();
  private shownFaces = new Map<string, number>();

  constructor(
    body: VrmClipPlayer,
    expressions: ExpressionAdapter | null,
    audio: AudioClockAdapter,
    callbacks: {
      onState?: (state: string, detail?: string) => void;
      log?: (msg: string, level?: string) => void;
      onExpression?: (name: string, value: number) => void;
    } = {},
  ) {
    this.body = body;
    this.expressions = expressions;
    this.audio = audio;
    this.onState = callbacks.onState;
    this.log = callbacks.log;
    this.onExpression = callbacks.onExpression;
  }

  async init(library: ClipManifestEntry[], preloadInitialOnly = true): Promise<void> {
    this.library = library;
    const toPreload = preloadInitialOnly
      ? library.filter((c) => c.state === 'Idle' || c.state === 'Talking' || c.state === 'Thinking')
      : library;
    await Promise.all(toPreload.map((clip) => this.body.preload(clip.url)));
    this.ready = true;
  }

  dispose(): void {
    this.ready = false;
    this.sequence++;
    this.body.cancelPendingLoad();
    for (const [name, overlay] of this.moodOverlays) {
      this.writeExpression(name, overlay.base);
    }
    this.moodOverlays.clear();
    this.activeMood = null;
    for (const name of this.shownFaces.keys()) this.writeExpression(name, 0);
    this.shownFaces.clear();
  }

  writeExpression(name: string, value: number): void {
    this.expressions?.setValue(name, value);
    this.onExpression?.(name, value);
  }

  setExpression(name: string, value: number): void {
    if (this.activeMood?.name === name) this.activeMood = null;
    this.moodOverlays.delete(name);
    this.writeExpression(name, value);
  }

  resetExpressions(): void {
    this.activeMood = null;
    this.moodOverlays.clear();
    this.shownFaces.clear();
    this.expressions?.resetValues?.();
  }

  releaseMood(): void {
    if (!this.activeMood) return;
    const overlay = this.moodOverlays.get(this.activeMood.name);
    if (overlay) {
      overlay.release = { from: overlay.weight, elapsed: 0 };
    }
    this.activeMood = null;
  }

  private moodOfClip(url: string | null): string | null {
    return this.library.find((c) => c.url === url && c.state === 'Mood')?.expression ?? null;
  }

  /** How far (0..1) a mood's own clip is playing, for poses that only make sense on top of that clip. */
  get moodClipShare(): number {
    if (this.mode !== 'preview' || this.previewLoading) return 0;
    const own = this.moodOfClip(this.body.url);
    if (!own || own !== this.lastMood) return 0;
    return this.body.loop ? 1 : ease((this.body.duration - this.body.t) / MOOD_RELEASE_SEC);
  }

  /** Put a mood on the face for some seconds, and for as long as speech goes on after that. */
  showMood(name: string, seconds: number): void {
    if (this.activeMood && this.activeMood.name !== name) this.releaseMood();
    this.lastMood = name;
    // Always return to neutral (base = 0) when a mood clip completes
    const base = 0;
    let overlay = this.moodOverlays.get(name);
    if (!overlay) {
      // A clip may already show this expression, which then goes on from there.
      overlay = { base, weight: Math.min(1, Math.max(0, this.clipFace(name))), release: null };
      this.moodOverlays.set(name, overlay);
    }
    overlay.release = null;
    this.activeMood = { name, from: overlay.weight, elapsed: 0, left: seconds };
  }

  /** Return to the automatic motions early. The mood stays only as long as it would after the last word. */
  interruptClip(): void {
    if (this.activeMood) this.activeMood.left = Math.min(this.activeMood.left, MOOD_LINGER_SEC);
    this.setMode('auto', true);
  }

  updateMood(dt: number): void {
    const active = this.activeMood;
    if (active) {
      active.elapsed += dt;
      const overlay = this.moodOverlays.get(active.name);
      if (overlay) overlay.weight = active.from + (1 - active.from) * ease(active.elapsed / MOOD_ATTACK_SEC);
      active.left -= dt;
      if (this.audio.speechTime !== null) active.left = Math.max(active.left, MOOD_LINGER_SEC);
      if (active.left <= 0) this.releaseMood();
    }
    for (const [name, overlay] of this.moodOverlays) {
      if (overlay.release) {
        overlay.release.elapsed += dt;
        overlay.weight = overlay.release.from * (1 - ease(overlay.release.elapsed / MOOD_RELEASE_SEC));
      }
      this.writeExpression(name, overlay.base + (1 - overlay.base) * overlay.weight);
      if (overlay.weight === 0 && this.activeMood?.name !== name) {
        this.moodOverlays.delete(name);
      }
    }
  }

  /** How far the current clip's own face shows an expression. */
  clipFace(name: string): number {
    return this.shownFaces.get(name) ?? 0;
  }

  /** Moves the face, and what follows it, along with a clip. A mood other than the clip's own takes its place. */
  private updateClipFace(dt: number): void {
    const file = this.body.url?.split('/').pop() ?? '';
    const tracks = this.body.playing ? this.clipFaces.get(file) : undefined;
    let worn = 0;
    const own = this.moodOfClip(this.body.url);
    for (const [name, overlay] of this.moodOverlays) if (name !== own) worn = Math.max(worn, overlay.weight);
    for (const name of new Set([...(tracks?.keys() ?? []), ...this.shownFaces.keys()])) {
      // The mood itself drives this expression now.
      if (this.moodOverlays.has(name)) {
        this.shownFaces.delete(name);
        continue;
      }
      const track = tracks?.get(name);
      const target = track ? trackAt(track, this.body.t) * (1 - worn) : 0;
      const before = this.shownFaces.get(name) ?? 0;
      // Eased, so that a change of clip in the middle of a track does not make the face jump.
      const shown = before + (target - before) * (1 - Math.exp(-dt / 0.08));
      if (target === 0 && shown < 0.001) this.shownFaces.delete(name);
      else this.shownFaces.set(name, shown);
      this.writeExpression(name, this.shownFaces.get(name) ?? 0);
    }
  }

  setMode(mode: string, keepMood = false): void {
    if (!keepMood) this.releaseMood();
    this.mode = mode;
    this.state = null;
    this.previewLoading = false;
    this.selecting = false;
    this.sequence++;
    this.body.cancelPendingLoad();
  }

  /** Play one clip, with `mood` on the face or else the clip's own. */
  async preview(url: string, loop = false, mood: string | null = null): Promise<void> {
    this.setMode('preview', mood !== null);
    this.state = 'Preview';
    const sequence = this.sequence;
    this.previewLoading = true;
    try {
      await this.body.load(url);
      if (sequence !== this.sequence) return;
      this.body.play({ loop, fadeSeconds: 0.4 });
      const name = mood ?? this.moodOfClip(url);
      // A model may bring a clip shorter than a mood takes to appear, so the mood gets a moment of its own.
      if (name) this.showMood(name, loop ? Infinity : Math.max(MOOD_LINGER_SEC, this.body.duration - MOOD_RELEASE_SEC));
      this.onState?.('Preview', url.split('/').pop());
    } catch (error) {
      if (sequence === this.sequence) this.setMode('auto', true);
      throw error;
    } finally {
      if (sequence === this.sequence) this.previewLoading = false;
    }
  }

  private choicesForState(state: string): ClipManifestEntry[] {
    const byFile = (filename: string): ClipManifestEntry | undefined =>
      this.library.find((c) => (c.url.split('/').pop() ?? c.url) === filename);

    if (state === 'Thinking') {
      const curated = THINKING_ROTATION_FILES.map(byFile).filter(
        (c): c is ClipManifestEntry => Boolean(c),
      );
      if (curated.length > 0) return curated;
    }

    if (state === 'Idle') {
      const curated = IDLE_ROTATION_FILES.map(byFile).filter(
        (c): c is ClipManifestEntry => Boolean(c),
      );
      if (curated.length > 0) return curated;
    }

    let choices = this.library.filter(
      (c) => c.state === state && c.expression === 'Neutral' && c.loop !== false,
    );
    if (!choices.length) {
      choices = this.library.filter((c) => c.state === 'Idle' && c.expression === 'Neutral');
    }
    return choices;
  }

  async select(state: string, advance = false): Promise<void> {
    this.state = state;
    const sequence = ++this.sequence;
    this.body.cancelPendingLoad();
    const choices = this.choicesForState(state);
    const previous = this.variantByState.get(state) ?? -1;
    const index = choices.length ? (previous + 1) % choices.length : 0;
    const clip = choices[index];
    if (!clip) {
      this.onState?.('Error', 'No idle clip available');
      return;
    }
    if (advance && choices.length < 2) return;
    this.variantByState.set(state, index);
    this.onState?.(
      state,
      clip.state === state ? clip.name : `using ${clip.state.toLowerCase()} motion`,
    );
    this.selecting = true;
    try {
      if (this.body.url !== clip.url || !this.body.playing) {
        const fadeSeconds = this.body.clip ? (state === 'Thinking' ? 0.55 : 0.4) : 0;
        await this.body.load(clip.url);
        if (sequence !== this.sequence) return;
        this.body.play({ loop: true, fadeSeconds });
        if (!fadeSeconds) this.body.update(0);
      }
    } catch (error) {
      if (sequence !== this.sequence) return;
      const msg = error instanceof Error ? error.message : String(error);
      this.onState?.('Error', msg);
      this.log?.(`motion: ${msg}`, 'err');
    } finally {
      if (sequence === this.sequence) this.selecting = false;
    }
  }

  update(
    dt: number,
    { thinking = false, listening = false, enabled = true }: { thinking?: boolean; listening?: boolean; enabled?: boolean } = {},
  ): void {
    const speaking = this.audio.speechTime !== null;
    if (this.ready && enabled && this.mode !== 'stream') {
      if (this.mode === 'preview') {
        if (!this.previewLoading && !this.body.playing) this.setMode('auto', true);
      }
      if (this.mode !== 'preview') {
        const nextState =
          this.mode === 'auto'
            ? speaking
              ? 'Talking'
              : thinking
                ? 'Thinking'
                : listening
                  ? 'Listening'
                  : 'Idle'
            : this.mode;
        if (nextState !== this.state) void this.select(nextState);
      }
      this.body.update(dt);
      const [loopsBeforeAdvance, secondsBeforeAdvance] = this.state === 'Thinking' ? [1, 3] : [2, 8];
      if (
        this.mode !== 'preview' &&
        !this.selecting &&
        this.body.completedLoops >= loopsBeforeAdvance &&
        // A model may bring a very short loop, which would otherwise give way to the next clip at once.
        this.body.completedLoops * this.body.duration >= secondsBeforeAdvance &&
        this.state
      ) {
        this.body.completedLoops = 0;
        void this.select(this.state, true);
      }
    }

    this.updateMood(dt);
    this.updateClipFace(dt);

    const target = speaking ? this.audio.speechLevel : 0;
    if (speaking || this.level > 0) {
      this.level +=
        (target - this.level) * (1 - Math.exp(-dt / (target > this.level ? 0.035 : 0.08)));
      if (!speaking && this.level < 0.001) this.level = 0;
      this.expressions?.setValue('aa', this.level);
    }
  }
}
