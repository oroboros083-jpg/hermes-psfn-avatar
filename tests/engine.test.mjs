import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

test('42 baked ARDY motion clips and clips.json manifest are valid', () => {
  const clipsDir = path.join(ROOT, 'clips');
  const manifest = JSON.parse(fs.readFileSync(path.join(clipsDir, 'clips.json'), 'utf8'));
  assert.equal(Array.isArray(manifest), true);
  assert.equal(manifest.length, 42);

  for (const entry of manifest) {
    const filename = path.basename(entry.url);
    const clipPath = path.join(clipsDir, filename);
    assert.equal(fs.existsSync(clipPath), true, `Missing clip file ${filename}`);
    const clip = JSON.parse(fs.readFileSync(clipPath, 'utf8'));
    assert.equal(Array.isArray(clip.bones), true);
    assert.equal(clip.bones.length, 27);
    assert.equal(clip.frames >= 2, true);
    assert.equal(clip.fps > 0, true);
    assert.equal(clip.globalQuat.length, clip.frames);
    assert.equal(clip.rootPos.length, clip.frames);
  }
});

test('3D Holo-Rig, VrmClipPlayer, CompanionPlayer mood envelopes, and emotion mapping execute end-to-end', async () => {
  // Bundle the TS engine modules in memory and import them as a data URL
  const bundled = await build({
    stdin: {
      contents: `
        export * from './src/engine/emotion-mapping.ts';
        export * from './src/engine/interactions.ts';
        export * from './src/engine/holo-avatar.ts';
        export * from './src/engine/vrm-clip-player.ts';
        export * from './src/engine/companion-player.ts';
        export * from './src/engine/model-motions.ts';
      `,
      resolveDir: ROOT,
      loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const code = bundled.outputFiles[0].text;
  const mod = await import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);

  // 1. Emotion mapping (VAD + discrete GoEmotions override)
  assert.equal(mod.vadQuadrantBase({ valence: 0.8, arousal: 0.75, dominance: 0.2 }), 'excited');
  assert.equal(mod.vadQuadrantBase({ valence: -0.6, arousal: 0.65, dominance: -0.5 }), 'anxious');
  assert.equal(
    mod.emotionalBaseFromSnapshot({
      vector: { valence: 0.1, arousal: 0.1, dominance: 0 },
      discrete: [{ label: 'curiosity', score: 0.82 }],
    }),
    'curious',
  );

  // 2. Touch gesture classifier
  const g = mod.classifyAvatarGesture(
    { durationMs: 120, deltaX: 2, deltaY: 3, sinceLastTapMs: 900 },
    ['tap', 'drag'],
  );
  assert.equal(g, 'tap');
  assert.deepEqual(mod.mapAvatarInteraction('head', g, 120), {
    kind: 'headpat',
    region: 'head',
    durationMs: 120,
  });

  // 3. Holo-Rig + VrmClipPlayer + CompanionPlayer on real baked ARDY clips
  const holo = mod.createHoloAvatar();
  const head = holo.getBoneNode('head');
  const leftUpperArm = holo.getBoneNode('leftUpperArm');
  assert.ok(head);
  assert.ok(leftUpperArm);
  const restArmQuat = leftUpperArm.quaternion.clone();

  const clipsDir = path.join(ROOT, 'clips');
  const manifest = JSON.parse(fs.readFileSync(path.join(clipsDir, 'clips.json'), 'utf8'));
  const fetchClip = async (url) => {
    const file = path.basename(url);
    return JSON.parse(fs.readFileSync(path.join(clipsDir, file), 'utf8'));
  };

  const audio = { speechTime: null, speechLevel: 0 };
  const clipPlayer = new mod.VrmClipPlayer(
    (name) => holo.getBoneNode(name),
    holo.getBoneNode('hips').position,
    fetchClip,
  );
  const companion = new mod.CompanionPlayer(clipPlayer, holo.expressionManager, audio);
  await companion.init(manifest, true);
  await companion.select('Idle');
  companion.update(0.25, { enabled: true });
  holo.update(0.25, 0.25);

  // Verify T-pose arm rotated into relaxed idle stance
  assert.equal(leftUpperArm.quaternion.equals(restArmQuat), false);

  // Preview Joy mood clip and verify facial expression envelope rises
  await companion.preview('./clips/Joy_Mood_01.json', false);
  companion.update(0.35, { enabled: true });
  holo.update(0.35, 0.6);
  assert.equal(holo.expressionManager.getValue('joy') > 0.5, true);

  // Simulate speaking and verify `aa` lip-sync weight rises
  audio.speechTime = 0.2;
  audio.speechLevel = 0.85;
  companion.update(0.1, { enabled: true });
  assert.equal(holo.expressionManager.getValue('aa') > 0.3, true);

  // Simulate tool use / thinking with no TTS audio: selects Thinking state, closes mouth,
  // and rotates through the 9-clip calm idle + hand-to-chin pondering sequence
  audio.speechTime = null;
  audio.speechLevel = 0;
  companion.setMode('auto');
  companion.update(0.65, { thinking: true, enabled: true });
  assert.equal(companion.state, 'Thinking');
  assert.equal(holo.expressionManager.getValue('aa'), 0);
  await new Promise((r) => setTimeout(r, 20));
  const firstThinkingUrl = clipPlayer.url;
  assert.ok(firstThinkingUrl.endsWith('Curiosity_Mood_02.json'));
  clipPlayer.completedLoops = 1;
  companion.update(0.1, { thinking: true, enabled: true });
  await new Promise((r) => setTimeout(r, 20));
  assert.ok(clipPlayer.url.endsWith('Neutral_Idle_01.json'));

  // A mood outlasts its clip while a reply is spoken, and leaves the face soon after the last word
  const step = async (seconds) => {
    for (let t = 0; t < seconds; t += 0.05) {
      companion.update(0.05, { enabled: true });
      await new Promise((r) => setImmediate(r));
    }
  };
  const face = (mood) => holo.expressionManager.getValue(mood);
  await companion.preview('./clips/Joy_Mood_01.json', false);
  audio.speechTime = 0.2;
  await step(0.5);
  assert.equal(companion.moodClipShare, 1);
  await step(9.5);
  assert.equal(companion.state, 'Talking');
  assert.equal(face('joy'), 1);
  assert.equal(companion.moodClipShare, 0);
  audio.speechTime = null;
  await step(2.5);
  assert.equal(face('joy'), 0);

  // A reaction wears the mood it was sent with, while its clip leaves clip-bound poses alone
  await companion.preview('./clips/Wave_Reaction_01.json', false, 'pride');
  await step(0.5);
  assert.equal(face('pride'), 1);
  assert.equal(companion.moodClipShare, 0);
  await step(4);
  assert.equal(face('pride'), 0);

  // The mood that was sent wins over the clip's own, and a clip that fails to load does not take the face with it
  await companion.preview('./clips/Amusement_Mood_01.json', false, 'embarrassment');
  await step(0.5);
  assert.equal(face('embarrassment'), 1);
  assert.equal(companion.moodClipShare, 0);
  companion.showMood('sadness', 2.4);
  await assert.rejects(companion.preview('./clips/Missing.json', false, 'sadness'));
  await step(0.5);
  assert.equal(face('sadness'), 1);

  // A clip without a mood moves the face the way the model asks, until a mood takes the face over
  const { parseModelMotions } = mod;
  const quats = Buffer.from(new Int16Array([0, 0, 0, 32767, 0, 0, 0, 32767]).buffer).toString('base64');
  const own = { fps: 2, frames: 2, bones: ['rightHand'], rootPos: [[0, 0, 0], [0, 0, 0]], quats };
  const brought = (extra) => parseModelMotions({ psfnMotions: { schema: 'psfn.model-motions/1', clips: { 'Pride_Mood_01.json': own }, faces: { 'Wave_Reaction_01.json': { smile: [[0, 0], [0.5, 1], [4, 1]] } }, ...extra } });
  companion.clipFaces = brought({}).faces;
  await companion.preview('./clips/Wave_Reaction_01.json', false);
  await step(1.5);
  assert.equal(face('smile') > 0.95, true);
  companion.showMood('sadness', 5);
  await step(1.2);
  assert.equal(face('smile') < 0.01, true);
  companion.releaseMood();
  await step(3);
  assert.equal(face('smile'), 0);

  // A model can tip a bone further along with a clip
  const headAt = async (bends) => {
    companion.body.bends = brought({ bends }).bends;
    await companion.preview('./clips/Wave_Reaction_01.json', false);
    await step(1.5);
    return companion.body.getBoneNode('head').quaternion.clone();
  };
  const [plain, lifted] = [await headAt({}), await headAt({ 'Wave_Reaction_01.json': { head: [[0, 0], [1, -20], [4, -20]] } })];
  assert.equal(Math.abs((plain.angleTo(lifted) * 180) / Math.PI - 20) < 0.5, true);

  // The clips a model brings use its own bone names; a model without any keeps the stock ones
  assert.deepEqual(brought({}).clips.get('Pride_Mood_01.json').globalQuat[1], [[0, 0, 0, 1]]);
  assert.equal(parseModelMotions({}).clips.size, 0);
  assert.throws(() => brought({ schema: 'other' }));
  assert.throws(() => brought({ faces: { x: { smile: [[1, 0], [0, 1]] } } }));

  companion.dispose();
  holo.dispose();
});

test('desktop/plugin.js and dashboard/dist/index.js bundles exist and stay under 1MB', () => {
  const desktopBundle = path.join(ROOT, 'desktop', 'plugin.js');
  const dashboardBundle = path.join(ROOT, 'dashboard', 'dist', 'index.js');
  assert.equal(fs.existsSync(desktopBundle), true);
  assert.equal(fs.existsSync(dashboardBundle), true);

  const desktopSizeKb = fs.statSync(desktopBundle).size / 1024;
  const dashboardSizeKb = fs.statSync(dashboardBundle).size / 1024;
  assert.equal(desktopSizeKb < 1024, true, `desktop/plugin.js is ${desktopSizeKb}KB`);
  assert.equal(dashboardSizeKb < 1024, true, `dashboard/dist/index.js is ${dashboardSizeKb}KB`);
});
