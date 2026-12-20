import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEV_CHARACTER_DEFAULT_FRAME_KEY,
  DEV_SPRINT_DEFAULT_FRAME_KEY,
  classifyHandlebarPoseType,
  createDefaultDevCharacterRigConfig,
  createDefaultDevCharacterStopOffsets,
  createDefaultDevSprintRigConfig,
  makeHandlebarPoseRigKey,
  normalizeDevCharacterRigConfig,
  normalizeDevSprintRigConfig,
  resolveCharacterRigConfigForFrameAndBar,
  resolveSprintRigConfigForFrameAndBar,
} from './devStudioMath';

test('classifyHandlebarPoseType distinguishes dropbar, bullhorn, and straight bar', () => {
  assert.equal(
    classifyHandlebarPoseType({ category: 'fixie', handlebar: 'dropbar-2-velobike-skat' }),
    'dropbar'
  );
  assert.equal(
    classifyHandlebarPoseType({ category: 'fixie', handlebar: 'bullhorn-1' }),
    'bullhorn'
  );
  assert.equal(
    classifyHandlebarPoseType({
      category: 'fixie',
      handlebar: 'custom',
      customName: 'Wide Riser Flat Bar',
    }),
    'straight'
  );
  assert.equal(
    classifyHandlebarPoseType({ category: 'mtb', mtbHandlebar: 'custom' }),
    'straight'
  );
});

test('resolveSprintRigConfigForFrameAndBar prioritizes frame+bar, then default+bar, then frame, then chassis', () => {
  const fixieDef = normalizeDevSprintRigConfig({ ...createDefaultDevSprintRigConfig(), swaySpeed: 1.0 });
  const mtbDef = normalizeDevSprintRigConfig({ ...createDefaultDevSprintRigConfig(), swaySpeed: 0.7 });
  const bullhornDef = normalizeDevSprintRigConfig({ ...createDefaultDevSprintRigConfig(), swaySpeed: 1.45 });
  const bikeDrop = normalizeDevSprintRigConfig({ ...createDefaultDevSprintRigConfig(), swaySpeed: 1.75 });
  const bikeFallback = normalizeDevSprintRigConfig({ ...createDefaultDevSprintRigConfig(), swaySpeed: 1.25 });

  const byBike = {
    'stock:tsunami-snm100': bikeFallback,
    [makeHandlebarPoseRigKey(DEV_SPRINT_DEFAULT_FRAME_KEY, 'bullhorn')]: bullhornDef,
    [makeHandlebarPoseRigKey('stock:tsunami-snm100', 'dropbar')]: bikeDrop,
  };

  assert.equal(
    resolveSprintRigConfigForFrameAndBar('stock:tsunami-snm100', 'dropbar', 'fixie', fixieDef, mtbDef, byBike).swaySpeed,
    1.75
  );
  assert.equal(
    resolveSprintRigConfigForFrameAndBar('stock:tsunami-snm100', 'bullhorn', 'fixie', fixieDef, mtbDef, byBike).swaySpeed,
    1.45
  );
  assert.equal(
    resolveSprintRigConfigForFrameAndBar('stock:tsunami-snm100', 'straight', 'fixie', fixieDef, mtbDef, byBike).swaySpeed,
    1.25
  );
  assert.equal(
    resolveSprintRigConfigForFrameAndBar('stock:unknown', 'straight', 'mtb', fixieDef, mtbDef, byBike).swaySpeed,
    0.7
  );
});

test('resolveCharacterRigConfigForFrameAndBar prioritizes frame+bar, then default+bar, then frame, then global', () => {
  const globalDef = normalizeDevCharacterRigConfig({
    ...createDefaultDevCharacterRigConfig(),
    handReachOffset: 0,
  });
  const straightDef = normalizeDevCharacterRigConfig({
    ...createDefaultDevCharacterRigConfig(),
    handReachOffset: -0.05,
  });
  const frameBullhorn = normalizeDevCharacterRigConfig({
    ...createDefaultDevCharacterRigConfig(),
    handReachOffset: 0.08,
  });
  const byBike = {
    [makeHandlebarPoseRigKey(DEV_CHARACTER_DEFAULT_FRAME_KEY, 'straight')]: straightDef,
    [makeHandlebarPoseRigKey('stock:tsunami-snm100', 'bullhorn')]: frameBullhorn,
  };

  assert.equal(
    resolveCharacterRigConfigForFrameAndBar('stock:tsunami-snm100', 'bullhorn', globalDef, byBike).handReachOffset,
    0.08
  );
  assert.equal(
    resolveCharacterRigConfigForFrameAndBar('stock:tsunami-snm100', 'straight', globalDef, byBike).handReachOffset,
    -0.05
  );
  assert.equal(
    resolveCharacterRigConfigForFrameAndBar('stock:tsunami-snm100', 'dropbar', globalDef, byBike).handReachOffset,
    0
  );
});

test('resolveSprintRigConfigForFrameAndBar and resolveCharacterRigConfigForFrameAndBar support uploaded handlebar selectors and fallback pose types', () => {
  const uploadedBarId = 'custom:cpart-wide-carbon-riser-prototype-with-extra-long-identifier-for-key-length-verification';
  const longFrameKey = 'dev:dev-custom-track-frameset-with-super-long-name-identifier-123456';
  const fullKey = makeHandlebarPoseRigKey(longFrameKey, uploadedBarId);
  assert.ok(fullKey.length > 120);

  const fixieDef = normalizeDevSprintRigConfig({ ...createDefaultDevSprintRigConfig(), swaySpeed: 1.0 });
  const mtbDef = normalizeDevSprintRigConfig({ ...createDefaultDevSprintRigConfig(), swaySpeed: 0.7 });
  const straightFallbackSprint = normalizeDevSprintRigConfig({ ...createDefaultDevSprintRigConfig(), swaySpeed: 1.3 });
  const uploadedSprint = normalizeDevSprintRigConfig({
    ...createDefaultDevSprintRigConfig(),
    swaySpeed: 1.85,
    points: {
      ...createDefaultDevSprintRigConfig().points,
      leftHand: [0.05, 0.08, -0.04],
      rightHand: [-0.05, 0.08, -0.04],
    },
  });

  const sprintByBike = {
    [makeHandlebarPoseRigKey(DEV_SPRINT_DEFAULT_FRAME_KEY, 'straight')]: straightFallbackSprint,
    [fullKey]: uploadedSprint,
  };

  const resolvedUploadedSprint = resolveSprintRigConfigForFrameAndBar(
    longFrameKey,
    uploadedBarId,
    'fixie',
    fixieDef,
    mtbDef,
    sprintByBike,
    'straight'
  );
  assert.equal(resolvedUploadedSprint.swaySpeed, 1.85);
  assert.deepEqual(resolvedUploadedSprint.points.leftHand, [0.05, 0.08, -0.04]);

  const resolvedOtherFrameUploadedSprint = resolveSprintRigConfigForFrameAndBar(
    'stock:tsunami-snm100',
    uploadedBarId,
    'fixie',
    fixieDef,
    mtbDef,
    sprintByBike,
    'straight'
  );
  assert.equal(resolvedOtherFrameUploadedSprint.swaySpeed, 1.3);

  const globalChar = normalizeDevCharacterRigConfig({
    ...createDefaultDevCharacterRigConfig(),
    handReachOffset: 0,
  });
  const straightChar = normalizeDevCharacterRigConfig({
    ...createDefaultDevCharacterRigConfig(),
    handReachOffset: -0.04,
  });
  const uploadedChar = normalizeDevCharacterRigConfig({
    ...createDefaultDevCharacterRigConfig(),
    handReachOffset: 0.11,
    stopOffsets: {
      hipHeightOffset: -0.06,
      hipForwardOffset: 0.04,
      hipSideOffset: -0.09,
      torsoLeanBiasDeg: 3,
      spineBendDeg: 4,
      headHeightOffset: 0.01,
      headForwardOffset: 0.02,
      headSideOffset: 0,
      handReachOffset: 0.05,
      handSideOffset: 0.03,
      handHeightOffset: 0.02,
      kneeOutwardOffset: 0.04,
      footHeightOffset: -0.05,
      footForwardOffset: 0.03,
    },
  });
  const charByBike = {
    [makeHandlebarPoseRigKey(DEV_CHARACTER_DEFAULT_FRAME_KEY, 'straight')]: straightChar,
    [fullKey]: uploadedChar,
  };

  const resolvedUploadedChar = resolveCharacterRigConfigForFrameAndBar(
    longFrameKey,
    uploadedBarId,
    globalChar,
    charByBike,
    'straight'
  );
  assert.equal(resolvedUploadedChar.handReachOffset, 0.11);
  assert.equal(resolvedUploadedChar.stopOffsets?.hipSideOffset, -0.09);

  const resolvedFallbackChar = resolveCharacterRigConfigForFrameAndBar(
    'stock:tsunami-snm100',
    uploadedBarId,
    globalChar,
    charByBike,
    'straight'
  );
  assert.equal(resolvedFallbackChar.handReachOffset, -0.04);
});

test('hand rotation normalizes, clamps, and preserves independent riding vs stopped values', () => {
  const defaultSprint = createDefaultDevSprintRigConfig();
  assert.deepEqual(defaultSprint.handRotationDeg, [0, 0, 0]);

  const customSprint = normalizeDevSprintRigConfig({
    ...defaultSprint,
    handRotationDeg: [24.26, -240, 65.5],
  });
  assert.deepEqual(customSprint.handRotationDeg, [24.3, -180, 65.5]);

  const defaultChar = createDefaultDevCharacterRigConfig();
  const defaultStop = createDefaultDevCharacterStopOffsets();
  assert.equal(defaultChar.handPitchDeg, 0);
  assert.equal(defaultChar.handYawDeg, 0);
  assert.equal(defaultChar.handRollDeg, 0);
  assert.equal(defaultStop.handPitchDeg, 0);
  assert.equal(defaultStop.handYawDeg, 0);
  assert.equal(defaultStop.handRollDeg, 0);

  const customChar = normalizeDevCharacterRigConfig({
    ...defaultChar,
    handPitchDeg: -15.44,
    handYawDeg: 32.19,
    handRollDeg: 250,
    stopOffsets: {
      ...defaultStop,
      handPitchDeg: 10.5,
      handYawDeg: -20.2,
      handRollDeg: -65,
    },
  });
  assert.equal(customChar.handPitchDeg, -15.4);
  assert.equal(customChar.handYawDeg, 32.2);
  assert.equal(customChar.handRollDeg, 180);
  assert.equal(customChar.stopOffsets?.handPitchDeg, 10.5);
  assert.equal(customChar.stopOffsets?.handYawDeg, -20.2);
  assert.equal(customChar.stopOffsets?.handRollDeg, -65);
});
