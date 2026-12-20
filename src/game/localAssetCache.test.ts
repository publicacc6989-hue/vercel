import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CORE_MAP_TEXTURE_URLS,
  cacheAllUploadedAssetsToLocal,
  cacheCoreMapsAndModelsToLocal,
  canAttemptLoadPart,
  clearLocalAssetCache,
  collectUploadedAssetDescriptors,
  computeItemVersionTag,
  createMemoryLocalAssetAdapter,
  deleteLocalPlayerData,
  fetchCachedOrNetworkArrayBuffer,
  fetchCachedOrNetworkText,
  formatLocalBytes,
  getAllLocalPlayerData,
  getLocalAssetBlob,
  getLocalAssetCacheStats,
  getLocalPlayerData,
  planIncrementalCatalogSync,
  putLocalAssetBlob,
  putLocalItem,
  putLocalManifest,
  putLocalPlayerData,
  runWithConcurrency,
  setLocalAssetStorageAdapterForTest,
} from './localAssetCache';

test('planIncrementalCatalogSync skips all downloads when manifest timestamp and catalog match locally', () => {
  const plan = planIncrementalCatalogSync({
    localManifest: {
      key: 'cloud-public',
      clientUpdatedAt: '2026-12-18T10:00:00.000Z',
      catalogItemIds: ['bike-a', 'ws-1'],
      publicConfig: {},
      savedAt: '2026-12-18T10:00:05.000Z',
    },
    localItemIds: ['bike-a', 'ws-1'],
    remoteClientUpdatedAt: '2026-12-18T10:00:00.000Z',
    remoteCatalogItemIds: ['bike-a', 'ws-1'],
  });

  assert.equal(plan.unchangedManifest, true);
  assert.deepEqual(plan.itemsToPrune, []);
  assert.deepEqual(plan.itemsToKeepLocal, ['bike-a', 'ws-1']);
});

test('planIncrementalCatalogSync flags missing/updated/deleted items and honors forceRefresh', () => {
  const updatedPlan = planIncrementalCatalogSync({
    localManifest: {
      key: 'cloud-public',
      clientUpdatedAt: '2026-12-18T10:00:00.000Z',
      catalogItemIds: ['bike-a', 'bike-old'],
      publicConfig: {},
      savedAt: '2026-12-18T10:00:05.000Z',
    },
    localItemIds: ['bike-a', 'bike-old'],
    remoteClientUpdatedAt: '2026-12-18T11:00:00.000Z',
    remoteCatalogItemIds: ['bike-a', 'bike-new'],
  });

  assert.equal(updatedPlan.unchangedManifest, false);
  assert.deepEqual(updatedPlan.itemsToPrune, ['bike-old']);
  assert.deepEqual(updatedPlan.itemsToKeepLocal, ['bike-a']);

  const forcedPlan = planIncrementalCatalogSync({
    localManifest: {
      key: 'cloud-public',
      clientUpdatedAt: '2026-12-18T10:00:00.000Z',
      catalogItemIds: ['bike-a'],
      publicConfig: {},
      savedAt: '2026-12-18T10:00:05.000Z',
    },
    localItemIds: ['bike-a'],
    remoteClientUpdatedAt: '2026-12-18T10:00:00.000Z',
    remoteCatalogItemIds: ['bike-a'],
    forceRefresh: true,
  });

  assert.equal(forcedPlan.unchangedManifest, false);
});

test('localAssetCache stores items and binary GLB blobs, reports accurate byte totals, and clears cleanly', async () => {
  const adapter = createMemoryLocalAssetAdapter();
  setLocalAssetStorageAdapterForTest(adapter);

  try {
    await putLocalManifest({
      key: 'cloud-public',
      clientUpdatedAt: '2026-12-18T12:00:00.000Z',
      catalogItemIds: ['bike-1'],
      publicConfig: { version: 3 },
      savedAt: '2026-12-18T12:00:01.000Z',
    });

    await putLocalItem({
      itemId: 'bike-1',
      kind: 'customBike',
      itemKey: 'custom-track',
      versionTag: computeItemVersionTag('2026-12-18T12:00:00.000Z', ['c0', 'c1']),
      data: { name: 'Carbon Track' },
      byteSize: 2048,
      updatedAt: '2026-12-18T12:00:00.000Z',
    });

    const glbBytes = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 1, 2, 3, 4]).buffer;
    await putLocalAssetBlob({
      blobKey: '/api/dev/assets/bike-1.glb',
      format: 'glb',
      payload: glbBytes,
      byteSize: glbBytes.byteLength,
      versionTag: 'v1',
      savedAt: '2026-12-18T12:00:02.000Z',
    });

    const loadedBlob = await getLocalAssetBlob('/api/dev/assets/bike-1.glb');
    assert.ok(loadedBlob);
    assert.equal(loadedBlob.byteSize, 8);
    assert.equal(loadedBlob.format, 'glb');

    const stats = await getLocalAssetCacheStats();
    assert.equal(stats.itemCount, 1);
    assert.equal(stats.blobCount, 1);
    assert.equal(stats.totalBytes, 2056);
    assert.equal(stats.manifestUpdatedAt, '2026-12-18T12:00:00.000Z');

    assert.equal(formatLocalBytes(0), '0 B');
    assert.equal(formatLocalBytes(2048), '2.0 KB');
    assert.equal(formatLocalBytes(2 * 1024 * 1024), '2.0 MB');

    await clearLocalAssetCache();
    const emptyStats = await getLocalAssetCacheStats();
    assert.equal(emptyStats.itemCount, 0);
    assert.equal(emptyStats.blobCount, 0);
    assert.equal(emptyStats.totalBytes, 0);
  } finally {
    setLocalAssetStorageAdapterForTest(null);
  }
});

test('canAttemptLoadPart skips known-missing URLs and preserves chunked payloadData parts', () => {
  const missing = new Set(['/api/dev/assets/dead-404.glb']);
  assert.equal(canAttemptLoadPart({ payloadUrl: '/api/dev/assets/dead-404.glb', payloadData: '' }, missing), false);
  assert.equal(canAttemptLoadPart({ payloadUrl: '/api/dev/assets/dead-404.glb', payloadData: 'base64glb' }, missing), true);
  assert.equal(canAttemptLoadPart({ payloadUrl: '/api/dev/assets/ok.glb', payloadData: '' }, missing), true);
  assert.equal(canAttemptLoadPart({ payloadUrl: '', payloadData: '' }, missing), false);
});

test('runWithConcurrency bounds active workers to protect cloud reads', async () => {
  let active = 0;
  let peak = 0;
  const order: number[] = [];

  await runWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    order.push(n);
    active--;
  });

  assert.ok(peak <= 2, `Expected peak concurrency <= 2, got ${peak}`);
  assert.equal(order.length, 6);
});

test('collectUploadedAssetDescriptors deduplicates URLs and gathers bikes, wheels, parts, HDRIs, meshes, textures, characters, and artworks', () => {
  const descriptors = collectUploadedAssetDescriptors({
    customBikes: [
      {
        id: 'bike-1',
        name: 'Tsunami Custom',
        chassis: 'fixie',
        description: '',
        baseFramesetId: 'tsunami-snm100',
        frameColor: '#fff',
        accentColor: '#000',
        available: true,
        fitment: {},
        partTransforms: {},
        importedParts: [
          {
            id: 'frame-1',
            slot: 'frame',
            name: 'Carbon Frame',
            format: 'glb',
            payloadData: '',
            payloadUrl: '/api/dev/assets/frame-1.glb',
            replaceStockSlot: true,
            transform: { pos: [0, 0, 0], rot: [0, 0, 0], scale: [1, 1, 1] },
          },
        ],
        compatibleParts: {},
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
    ],
    customWheelsets: [
      {
        id: 'ws-1',
        name: 'Deep Carbon',
        chassis: 'fixie',
        spec: '',
        rollBonus: 1,
        gripBonus: 1,
        available: true,
        frontWheelPart: {
          id: 'fw-1',
          slot: 'frontWheel',
          name: 'Front',
          format: 'obj',
          payloadData: 'v 0 0 0',
          replaceStockSlot: true,
          transform: { pos: [0, 0, 0], rot: [0, 0, 0], scale: [1, 1, 1] },
        },
        rearWheelPart: null,
        cogTransform: { pos: [0, 0, 0], rot: [0, 0, 0], scale: [1, 1, 1] },
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
    ],
    customParts: [],
    stockBikeOverrides: {},
    mapHdris: {
      mountain: {
        mapId: 'mountain',
        enabled: true,
        name: 'Alps Sunset',
        format: 'hdr',
        payloadData: '',
        payloadUrl: '/api/dev/assets/alps.hdr',
        envIntensity: 1,
        backgroundIntensity: 1,
        backgroundBlurriness: 0,
        rotationDeg: 0,
        exposure: 1,
        useAsEnvironment: true,
        fogMode: 'horizon',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
    },
    mapStudioMeshes: [
      {
        id: 'm1',
        name: 'Arch Gate',
        category: 'props',
        sourceKind: 'imported',
        format: 'glb',
        payloadUrl: '/api/dev/assets/arch.glb',
        createdAt: '2026-12-19T00:00:00.000Z',
      },
    ],
    mapStudioTextures: [
      {
        id: 't1',
        name: 'Asphalt',
        category: 'road',
        sourceKind: 'imported',
        payloadUrl: '/api/dev/assets/asphalt.png',
        createdAt: '2026-12-19T00:00:00.000Z',
      },
    ],
    customArtworks: [
      { id: 'local-1', name: 'Local', subtitle: '', path: '/artworks/bg.png', createdAt: '' },
      { id: 'cloud-1', name: 'Cloud Art', subtitle: '', path: '/api/dev/assets/wp.png', createdAt: '' },
    ],
  });

  assert.equal(descriptors.length, 6);
  assert.deepEqual(
    descriptors.map((d) => d.kind),
    ['bike-part', 'wheel-part', 'hdri', 'map-mesh', 'map-texture', 'artwork']
  );
});

test('cacheAllUploadedAssetsToLocal downloads missing assets once and skips cached ones on subsequent joins', async () => {
  const adapter = createMemoryLocalAssetAdapter();
  setLocalAssetStorageAdapterForTest(adapter);

  const fetchedUrls: string[] = [];
  const fakeFetch = (async (url: string) => {
    fetchedUrls.push(String(url));
    if (String(url).endsWith('.obj')) {
      return new Response('v 0 0 0\nv 1 0 0\n', { status: 200 });
    }
    return new Response(new Uint8Array([0x67, 0x6c, 0x54, 0x46, 9, 8]), { status: 200 });
  }) as unknown as typeof fetch;

  const sampleState = {
    customBikes: [
      {
        id: 'bike-1',
        name: 'Track Pro',
        chassis: 'fixie' as const,
        description: '',
        baseFramesetId: 'tsunami-snm100',
        frameColor: '#fff',
        accentColor: '#000',
        available: true,
        fitment: {},
        partTransforms: {},
        importedParts: [
          {
            id: 'frame-glb',
            slot: 'frame' as const,
            name: 'Frame',
            format: 'glb' as const,
            payloadData: '',
            payloadUrl: '/api/dev/assets/frame.glb',
            replaceStockSlot: true,
            transform: { pos: [0, 0, 0] as [number, number, number], rot: [0, 0, 0] as [number, number, number], scale: [1, 1, 1] as [number, number, number] },
          },
          {
            id: 'bar-obj',
            slot: 'handlebar' as const,
            name: 'Drops',
            format: 'obj' as const,
            payloadData: '',
            payloadUrl: '/api/dev/assets/drops.obj',
            replaceStockSlot: true,
            transform: { pos: [0, 0, 0] as [number, number, number], rot: [0, 0, 0] as [number, number, number], scale: [1, 1, 1] as [number, number, number] },
          },
        ],
        compatibleParts: {},
        createdAt: '2026-12-19T00:00:00.000Z',
        updatedAt: '2026-12-19T00:00:00.000Z',
      },
    ],
    customWheelsets: [],
    customParts: [],
    stockBikeOverrides: {},
    mapHdris: {},
    customArtworks: [],
  };

  try {
    const first = await cacheAllUploadedAssetsToLocal(sampleState, { fetchFn: fakeFetch });
    assert.equal(first.totalAssets, 2);
    assert.equal(first.downloadedAssets, 2);
    assert.equal(first.skippedCachedAssets, 0);
    assert.equal(first.failedAssets, 0);
    assert.equal(fetchedUrls.length, 2);

    const frameBlob = await getLocalAssetBlob('/api/dev/assets/frame.glb');
    const barBlob = await getLocalAssetBlob('/api/dev/assets/drops.obj');
    assert.ok(frameBlob?.payload instanceof ArrayBuffer);
    assert.equal(typeof barBlob?.payload, 'string');

    // Second join: already cached on device -> 0 network fetches!
    const second = await cacheAllUploadedAssetsToLocal(sampleState, { fetchFn: fakeFetch });
    assert.equal(second.totalAssets, 2);
    assert.equal(second.downloadedAssets, 0);
    assert.equal(second.skippedCachedAssets, 2);
    assert.equal(fetchedUrls.length, 2);

    // Force redownload: fetches both again
    const forced = await cacheAllUploadedAssetsToLocal(sampleState, {
      fetchFn: fakeFetch,
      forceRefresh: true,
    });
    assert.equal(forced.downloadedAssets, 2);
    assert.equal(fetchedUrls.length, 4);
  } finally {
    setLocalAssetStorageAdapterForTest(null);
  }
});

test('fetchCachedOrNetworkArrayBuffer and Text cache once in IndexedDB and reuse locally', async () => {
  const adapter = createMemoryLocalAssetAdapter();
  setLocalAssetStorageAdapterForTest(adapter);

  const calls: string[] = [];
  const fakeFetch = (async (url: string) => {
    calls.push(String(url));
    if (String(url).endsWith('.json')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response(new Uint8Array([1, 2, 3, 4, 5]), { status: 200 });
  }) as unknown as typeof fetch;

  try {
    const ab1 = await fetchCachedOrNetworkArrayBuffer('/models/test.bin', { fetchFn: fakeFetch });
    const ab2 = await fetchCachedOrNetworkArrayBuffer('/models/test.bin', { fetchFn: fakeFetch });
    assert.equal(ab1.byteLength, 5);
    assert.equal(ab2.byteLength, 5);
    assert.equal(calls.length, 1);

    const t1 = await fetchCachedOrNetworkText('/models/manifest.json', { fetchFn: fakeFetch });
    const t2 = await fetchCachedOrNetworkText('/models/manifest.json', { fetchFn: fakeFetch });
    assert.equal(t1, JSON.stringify({ ok: true }));
    assert.equal(t2, t1);
    assert.equal(calls.length, 2);
  } finally {
    setLocalAssetStorageAdapterForTest(null);
  }
});

test('cacheCoreMapsAndModelsToLocal caches map manifests, chunks, textures, and stock models once', async () => {
  const adapter = createMemoryLocalAssetAdapter();
  setLocalAssetStorageAdapterForTest(adapter);

  const calls: string[] = [];
  const fakeFetch = (async (url: string) => {
    const u = String(url);
    calls.push(u);
    if (u === '/models/lcg3-parts/manifest.json') {
      return new Response(
        JSON.stringify({
          totalBytes: 8,
          parts: [
            { path: '/models/lcg3-parts/part-000.bin', bytes: 4 },
            { path: '/models/lcg3-parts/part-001.bin', bytes: 4 },
          ],
        }),
        { status: 200 }
      );
    }
    if (u === '/models/city-map/manifest.json') {
      return new Response(
        JSON.stringify({
          chunks: [{ path: '/models/city-map/chunks/c_0_0.bin', bytes: 4 }],
          textures: ['/models/city-map/textures/t_00.webp'],
        }),
        { status: 200 }
      );
    }
    if (u.endsWith('.obj')) {
      return new Response('v 0 0 0\n', { status: 200 });
    }
    return new Response(new Uint8Array([10, 20, 30, 40]), { status: 200 });
  }) as unknown as typeof fetch;

  try {
    const first = await cacheCoreMapsAndModelsToLocal({ fetchFn: fakeFetch, concurrency: 2 });
    assert.equal(first.failedAssets, 0);
    assert.ok(first.downloadedAssets >= 4);
    const firstCalls = calls.length;

    const second = await cacheCoreMapsAndModelsToLocal({ fetchFn: fakeFetch, concurrency: 2 });
    assert.equal(second.downloadedAssets, 0);
    assert.equal(second.skippedCachedAssets, first.totalAssets);
    assert.equal(calls.length, firstCalls);

    // Confirm all PBR map textures were cached in IndexedDB during the core sync
    assert.ok(CORE_MAP_TEXTURE_URLS.length >= 30);
    for (const texUrl of CORE_MAP_TEXTURE_URLS) {
      const cachedTex = await getLocalAssetBlob(texUrl);
      assert.ok(cachedTex, `Expected core map texture to be cached: ${texUrl}`);
    }
  } finally {
    setLocalAssetStorageAdapterForTest(null);
  }
});

test('localAssetCache playerData store supports CRUD, byte totals, and clearLocalAssetCache', async () => {
  const adapter = createMemoryLocalAssetAdapter();
  setLocalAssetStorageAdapterForTest(adapter);

  try {
    await putLocalPlayerData({
      playerKey: 'player-save:uid-1',
      data: { bestScore: 4200, progression: { rankPoints: 120 } },
      byteSize: 512,
      updatedAt: '2026-12-20T01:00:00.000Z',
      savedAt: '2026-12-20T01:00:05.000Z',
    });
    await putLocalPlayerData({
      playerKey: 'player-save:local',
      data: { bestScore: 1000, progression: { rankPoints: 20 } },
      byteSize: 256,
      updatedAt: '2026-12-20T01:01:00.000Z',
      savedAt: '2026-12-20T01:01:05.000Z',
    });

    const loaded = await getLocalPlayerData('player-save:uid-1');
    assert.ok(loaded);
    assert.equal((loaded.data as { bestScore: number }).bestScore, 4200);

    const all = await getAllLocalPlayerData();
    assert.equal(all.length, 2);

    let stats = await getLocalAssetCacheStats();
    assert.equal(stats.playerRecordCount, 2);
    assert.equal(stats.totalBytes, 768);

    await deleteLocalPlayerData('player-save:local');
    assert.equal(await getLocalPlayerData('player-save:local'), null);
    stats = await getLocalAssetCacheStats();
    assert.equal(stats.playerRecordCount, 1);
    assert.equal(stats.totalBytes, 512);

    await clearLocalAssetCache();
    stats = await getLocalAssetCacheStats();
    assert.equal(stats.playerRecordCount, 0);
    assert.equal(stats.totalBytes, 0);
  } finally {
    setLocalAssetStorageAdapterForTest(null);
  }
});
