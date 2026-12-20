import assert from 'node:assert/strict';
import test from 'node:test';
import {
  clearPendingPlayerCloudSave,
  diffPlayerSaveFields,
  hasPendingPlayerCloudSave,
  loadPendingPlayerCloudSave,
  PENDING_PLAYER_CLOUD_SAVE_KEY,
  savePendingPlayerCloudSave,
  shouldRequireManualSyncOnStart,
  shouldRequireSyncAfterDevUpdate,
  shouldRunPersistingSyncOnGameplayExit,
  shouldShowStartupSyncOverlay,
  type PlayerCloudSavePayload,
  type StorageLike,
} from './cloudSync.ts';
import { DEFAULT_PLAYER_PROGRESSION } from './playerStats.ts';
import { DEFAULT_BIKE_CONFIG, DEFAULT_SETTINGS } from './types.ts';

function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem(key) {
      return map.has(key) ? map.get(key)! : null;
    },
    setItem(key, value) {
      map.set(key, value);
    },
    removeItem(key) {
      map.delete(key);
    },
  };
}

function makeSampleSave(overrides: Partial<PlayerCloudSavePayload> = {}): PlayerCloudSavePayload {
  return {
    bestScore: 1200,
    progression: { ...DEFAULT_PLAYER_PROGRESSION, cash: 500 },
    bikeConfig: { ...DEFAULT_BIKE_CONFIG },
    categoryBuilds: {
      fixie: { ...DEFAULT_BIKE_CONFIG, category: 'fixie' },
      mtb: { ...DEFAULT_BIKE_CONFIG, category: 'mtb' },
    },
    savedBuilds: [],
    customFrames: [],
    customHandlebars: [],
    settings: { ...DEFAULT_SETTINGS },
    linkedUsername: 'rider1',
    linkedBetaCode: '',
    clientUpdatedAt: '2026-12-19T12:00:00.000Z',
    ...overrides,
  };
}

test('diffPlayerSaveFields returns empty diff for canonical-equal objects with different key order', () => {
  const bodyA: Record<string, unknown> = {
    bestScore: 1200,
    settings: { musicVolume: 0.5, sfxVolume: 0.8 },
    linkedUsername: 'rider1',
  };
  const first = diffPlayerSaveFields(undefined, bodyA);
  assert.deepEqual(first.changedKeys.sort(), ['bestScore', 'linkedUsername', 'settings']);

  const bodyB: Record<string, unknown> = {
    linkedUsername: 'rider1',
    settings: { sfxVolume: 0.8, musicVolume: 0.5 },
    bestScore: 1200,
  };
  const second = diffPlayerSaveFields(first.nextFieldHashes, bodyB);
  assert.deepEqual(second.changedKeys, []);
  assert.deepEqual(second.changedFields, {});
});

test('diffPlayerSaveFields emits only the top-level fields that changed', () => {
  const initialBody: Record<string, unknown> = {
    bestScore: 1200,
    progression: { cash: 500, rankPoints: 10 },
    settings: { sfxVolume: 0.8 },
    linkedUsername: 'rider1',
  };
  const { nextFieldHashes } = diffPlayerSaveFields(undefined, initialBody);

  const nextBody: Record<string, unknown> = {
    ...initialBody,
    bestScore: 1550,
    settings: { sfxVolume: 0.6 },
  };
  const diff = diffPlayerSaveFields(nextFieldHashes, nextBody);
  assert.deepEqual(diff.changedKeys.sort(), ['bestScore', 'settings']);
  assert.deepEqual(diff.changedFields, {
    bestScore: 1550,
    settings: { sfxVolume: 0.6 },
  });
});

test('pending player cloud save queue persists, scopes by uid, and clears safely', () => {
  const storage = createMemoryStorage();
  const save = makeSampleSave({ bestScore: 4200 });

  assert.equal(hasPendingPlayerCloudSave('uid-a', storage), false);
  assert.equal(savePendingPlayerCloudSave('uid-a', save, 'offline', storage), true);
  assert.equal(hasPendingPlayerCloudSave('uid-a', storage), true);
  assert.equal(hasPendingPlayerCloudSave('uid-b', storage), false);

  const loaded = loadPendingPlayerCloudSave('uid-a', storage);
  assert.ok(loaded);
  assert.equal(loaded.uid, 'uid-a');
  assert.equal(loaded.reason, 'offline');
  assert.equal(loaded.save.bestScore, 4200);

  // Clearing for another uid must NOT erase uid-a's unsent save
  clearPendingPlayerCloudSave('uid-b', storage);
  assert.equal(hasPendingPlayerCloudSave('uid-a', storage), true);

  // Clearing for uid-a removes the record cleanly
  clearPendingPlayerCloudSave('uid-a', storage);
  assert.equal(hasPendingPlayerCloudSave('uid-a', storage), false);
  assert.equal(storage.getItem(PENDING_PLAYER_CLOUD_SAVE_KEY), null);
});

test('startup shows full-screen sync overlay once on start until synced and disables persisting sync on exit', () => {
  assert.equal(shouldRequireManualSyncOnStart(false), true);
  assert.equal(shouldRequireManualSyncOnStart(true), false);
  assert.equal(shouldRunPersistingSyncOnGameplayExit(), false);
  assert.equal(shouldShowStartupSyncOverlay(true, false, true, false), true);
  assert.equal(shouldShowStartupSyncOverlay(false, false, true, false), false);
  assert.equal(shouldShowStartupSyncOverlay(true, true, true, false), false);
  assert.equal(shouldShowStartupSyncOverlay(true, false, false, false), false);
  assert.equal(shouldShowStartupSyncOverlay(true, false, true, true), false);
});

test('player-facing availability updates re-open the sync popup when finished, dev-only updates do not', () => {
  assert.equal(
    shouldRequireSyncAfterDevUpdate({
      devOnly: false,
      isAutostart: false,
      requireSyncAfterUpdate: true,
    }),
    true
  );
  assert.equal(
    shouldRequireSyncAfterDevUpdate({
      devOnly: true,
      isAutostart: false,
      requireSyncAfterUpdate: true,
    }),
    false
  );
  assert.equal(
    shouldRequireSyncAfterDevUpdate({
      devOnly: false,
      isAutostart: false,
      requireSyncAfterUpdate: false,
    }),
    false
  );
  assert.equal(
    shouldRequireSyncAfterDevUpdate({
      devOnly: false,
      isAutostart: true,
      requireSyncAfterUpdate: true,
    }),
    false
  );
});


