import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import type { ViteDevServer } from 'vite';
import { WebSocket, WebSocketServer } from 'ws';
import { LocalAccountStore } from './src/game/accountStore.ts';
import type { AdminPlayerSummary, PlayerAccountPublic } from './src/game/accountTypes.ts';
import {
  findDuplicateLimitedBikes,
  getRankTier,
  purchaseCatalogItem,
} from './src/game/playerStats.ts';
import { DevStudioStore } from './src/game/devStudioStore.ts';
import { FeedbackStore } from './src/game/feedbackStore.ts';
import {
  isValidFeedbackId,
  normalizeFeedbackStatus,
  sanitizeFeedbackText,
  FEEDBACK_LIMITS,
  summarizeFeedbackReports,
} from './src/game/feedbackTypes.ts';
import {
  doesAvailabilityUpdateAffectPlayers,
  hasNonDefaultDevStudioContent,
  isCatalogItemAvailableForUser,
  isDeveloperAccount,
  normalizeCatalogPrice,
  VALID_DEV_MAP_IDS,
} from './src/game/devStudioMath.ts';
import {
  applyHydratedItemToState,
  buildCloudPublicConfigFields,
  CATALOG_STUDIO_ITEM_KINDS,
  canonicalJsonStringify,
  collectReferencedDevAssetFilenames,
  createBaseStudioStateFromPublicData,
  extractStudioItemsForCloud,
  hydrateCatalogItemSync,
  reassembleChunksSync,
  splitPayloadToChunks,
  toCloudStudioItemId,
  type CatalogStudioItemKind,
} from './src/game/devStudioCloudCodec.ts';
import { DEV_UPDATE_LOADING_MIN_MS, type DevAudienceAvailability, type DevStudioState } from './src/game/devStudioTypes.ts';
import {
  createDefaultMaintenanceState,
  normalizeMaintenanceState,
  RESUME_COUNTDOWN_MS,
  type MaintenanceHoldState,
} from './src/game/maintenanceTypes.ts';
import type { BikeCategory, MapId } from './src/game/types.ts';
import {
  MultiplayerRoomManager,
  sanitizeRoomText,
  type LeaveRoomOutcome,
} from './src/game/multiplayerRooms.ts';
import { isSqlConfigured } from './src/db/index.ts';
import {
  createFeedbackReportSql,
  deleteDevStudioChunkSql,
  deleteDevStudioItemSql,
  deleteFeedbackReportSql,
  getDevStudioBackupSql,
  getDevStudioChunkSql,
  getDevStudioChunksByParentIdsSql,
  getDevStudioChunksByParentSql,
  getDevStudioItemSql,
  getDevStudioPublicConfigSql,
  getPlayerSaveByUid,
  getUserRoleByUid,
  listDevStudioItemsSql,
  listFeedbackReportsSql,
  listPublicLeaderboardSql,
  updateFeedbackReportSql,
  upsertDevStudioBackupSql,
  upsertDevStudioChunkSql,
  upsertDevStudioChunksBatchSql,
  upsertDevStudioItemSql,
  upsertDevStudioPublicConfigSql,
  upsertLeaderboardEntrySql,
  upsertPlayerSaveByUid,
  upsertUserRecord,
  wipeDevStudioMeshesSql,
} from './src/db/queries.ts';
import {
  isVerifiedAdminToken,
  requireAuth,
  type AuthRequest,
} from './src/middleware/auth.ts';
import { mergeFeedbackReports, type FeedbackReport } from './src/game/feedbackTypes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
function resolveServerPort(): number {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port' || arg === '-p') {
      const next = Number(args[i + 1]);
      if (Number.isInteger(next) && next > 0) return next;
    } else if (arg.startsWith('--port=')) {
      const val = Number(arg.slice('--port='.length));
      if (Number.isInteger(val) && val > 0) return val;
    }
  }
  return Number(process.env.PORT) || 3000;
}

const PORT = resolveServerPort();
const DIST_DIR = path.resolve(__dirname, 'dist');
const IS_RUNNING_UNDER_TSX = process.execArgv.some((arg) => arg.includes('tsx'));
const IS_PROD =
  process.env.NODE_ENV === 'production' ||
  (process.env.NODE_ENV !== 'development' &&
    process.env.npm_lifecycle_event !== 'dev' &&
    !IS_RUNNING_UNDER_TSX &&
    fs.existsSync(DIST_DIR));

const QUEUE_BOT_FALLBACK_MS = 2200;
const DRAG_COUNTDOWN_MS = 3200;

interface DragRivalProfile {
  name: string;
  frameColor: string;
  accentColor: string;
  jerseyId: string;
  helmetColor: string;
  frameset: string;
  betaSlot?: number;
  dsWins?: number;
  dsLosses?: number;
  rankName?: string;
}

interface ClientSession {
  id: string;
  ws: WebSocket;
  accountId: string | null;
  username: string | null;
  playerName: string;
  bikePreview: DragRivalProfile;
  matchId: string | null;
  queueTimer: ReturnType<typeof setTimeout> | null;
  lastHeartbeatMs: number;
  msgCountWindowStart: number;
  msgCountInWindow: number;
}

interface PvPMatch {
  id: string;
  p1Id: string;
  p2Id: string;
  falseStarts: Record<string, number>;
  finished: boolean;
  startAtMs: number;
}

const BOT_PROFILES: DragRivalProfile[] = [
  {
    name: 'Kenji · Keirin NJS',
    frameColor: '#18181b',
    accentColor: '#f59e0b',
    jerseyId: 'keirin-njs-stripe',
    helmetColor: '#f8fafc',
    frameset: 'tsunami-snm100',
  },
  {
    name: 'Mateo · Manila Fixed',
    frameColor: '#dc2626',
    accentColor: '#fef08a',
    jerseyId: 'manila-alleycat-gold',
    helmetColor: '#ef4444',
    frameset: 'tsunami-snm100',
  },
  {
    name: 'Sora · Bayfront Sprint',
    frameColor: '#7c3aed',
    accentColor: '#38bdf8',
    jerseyId: 'cyber-cyan-grid',
    helmetColor: '#e2e8f0',
    frameset: 'tsunami-snm100',
  },
  {
    name: 'Rico · Carbon Track',
    frameColor: '#e11d48',
    accentColor: '#f8fafc',
    jerseyId: 'crimson-lightning',
    helmetColor: '#18181b',
    frameset: 'tsunami-snm100',
  },
];

function sanitizeShortText(raw: unknown, fallback: string, maxLen = 28): string {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\r\n\t\0<>]/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, maxLen) : fallback;
}

function sanitizeHexColor(raw: unknown, fallback: string): string {
  if (typeof raw === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.trim())) {
    return raw.trim();
  }
  return fallback;
}

function sanitizeProfile(raw: unknown, fallbackName = 'Track Rider'): DragRivalProfile {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  return {
    name: sanitizeShortText(obj.name, fallbackName, 28),
    frameColor: sanitizeHexColor(obj.frameColor, '#dc2626'),
    accentColor: sanitizeHexColor(obj.accentColor, '#f59e0b'),
    jerseyId: sanitizeShortText(obj.jerseyId, 'apex-factory-red', 32),
    helmetColor: sanitizeHexColor(obj.helmetColor, '#f8fafc'),
    frameset: 'tsunami-snm100',
  };
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function extractBearerToken(req: express.Request): string | null {
  const auth = req.headers.authorization;
  if (typeof auth !== 'string') return null;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

async function parseMultipartFile(req: express.Request): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const contentType = req.headers['content-type'] || '';
    const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^\s]+))/i);
    if (!boundaryMatch) {
      resolve(null);
      return;
    }
    const boundary = boundaryMatch[1] || boundaryMatch[2];
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => {
      try {
        const buffer = Buffer.concat(chunks);
        const boundaryBuf = Buffer.from(`--${boundary}`);
        let start = buffer.indexOf(boundaryBuf);
        if (start === -1) {
          resolve(null);
          return;
        }
        start += boundaryBuf.length;
        while (start < buffer.length) {
          if (buffer[start] === 45 && buffer[start + 1] === 45) {
            break;
          }
          if (buffer[start] === 13 && buffer[start + 1] === 10) start += 2;

          const headerEnd = buffer.indexOf(Buffer.from('\r\n\r\n'), start);
          if (headerEnd === -1) break;
          const headers = buffer.subarray(start, headerEnd).toString('utf8');
          const bodyStart = headerEnd + 4;

          const nextBoundary = buffer.indexOf(boundaryBuf, bodyStart);
          if (nextBoundary === -1) break;

          let bodyEnd = nextBoundary;
          if (buffer[bodyEnd - 2] === 13 && buffer[bodyEnd - 1] === 10) {
            bodyEnd -= 2;
          }

          const partBody = buffer.subarray(bodyStart, bodyEnd);
          if (headers.includes('filename=') || headers.includes('name="file"') || headers.includes('name="studioState"')) {
            const text = partBody.toString('utf8');
            const json = JSON.parse(text);
            resolve(json);
            return;
          }

          start = nextBoundary + boundaryBuf.length;
        }
        resolve(null);
      } catch {
        resolve(null);
      }
    });
    req.on('error', () => resolve(null));
  });
}

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  const jsonParser = express.json({ limit: '1gb' });
  app.use((req, res, next) => {
    if (
      req.path === '/api/dev/assets/chunk' ||
      (req.path === '/api/dev/import' && (req.headers['content-type'] || '').includes('multipart/form-data'))
    ) {
      next();
      return;
    }
    jsonParser(req, res, next);
  });

  const accountStore = new LocalAccountStore(path.resolve(__dirname, 'data', 'accounts.json'));
  const devStudioStore = new DevStudioStore(path.resolve(__dirname, 'data', 'dev-studio.json'));
  const feedbackStore = new FeedbackStore(path.resolve(__dirname, 'data', 'feedback.json'));
  const feedbackRateMap = new Map<string, number[]>();
  const maintenanceFilePath = path.resolve(__dirname, 'data', 'maintenance.json');
  let resumeCountdownTimer: NodeJS.Timeout | null = null;

  function loadMaintenanceState(): MaintenanceHoldState {
    try {
      if (fs.existsSync(maintenanceFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(maintenanceFilePath, 'utf8'));
        return normalizeMaintenanceState(parsed);
      }
    } catch {
      // fall through to default
    }
    return createDefaultMaintenanceState();
  }

  function saveMaintenanceState(next: MaintenanceHoldState): MaintenanceHoldState {
    const dir = path.dirname(maintenanceFilePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const tmp = `${maintenanceFilePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, maintenanceFilePath);
    return next;
  }

  let maintenanceState: MaintenanceHoldState = loadMaintenanceState();

  function clearResumeCountdownTimer(): void {
    if (resumeCountdownTimer) {
      clearTimeout(resumeCountdownTimer);
      resumeCountdownTimer = null;
    }
  }

  function scheduleResumeAutoRelease(state: MaintenanceHoldState): void {
    clearResumeCountdownTimer();
    if (!state.active || state.phase !== 'countdown' || !state.countdownEndsAt) return;
    const delayMs = Math.max(0, state.countdownEndsAt - Date.now());
    resumeCountdownTimer = setTimeout(() => {
      resumeCountdownTimer = null;
      maintenanceState = saveMaintenanceState({
        ...maintenanceState,
        active: false,
        phase: 'waiting',
        countdownEndsAt: null,
        updatedAt: new Date().toISOString(),
      });
      broadcastAllClients({
        type: 'dev:maintenance_state',
        state: maintenanceState,
      });
    }, delayMs);
  }

  if (maintenanceState.active && maintenanceState.phase === 'countdown') {
    if (!maintenanceState.countdownEndsAt || maintenanceState.countdownEndsAt <= Date.now()) {
      maintenanceState = saveMaintenanceState({
        ...maintenanceState,
        active: false,
        phase: 'waiting',
        countdownEndsAt: null,
        updatedAt: new Date().toISOString(),
      });
    } else {
      scheduleResumeAutoRelease(maintenanceState);
    }
  }

  const clients = new Map<string, ClientSession>();
  const waitingQueue: string[] = [];
  const matches = new Map<string, PvPMatch>();
  const roomManager = new MultiplayerRoomManager();

  function sendToClientIds(ids: string[], payload: Record<string, unknown>): void {
    if (ids.length === 0) return;
    const serialized = JSON.stringify(payload);
    for (const id of ids) {
      const target = clients.get(id);
      if (target && target.ws.readyState === WebSocket.OPEN) {
        target.ws.send(serialized);
      }
    }
  }

  function broadcastRoomsList(): void {
    broadcastAllClients({
      type: 'mp:rooms:list',
      rooms: roomManager.listRooms(),
    });
  }

  function notifyRoomLeave(outcome: LeaveRoomOutcome | null, departedClientId: string): void {
    if (!outcome) return;
    if (!outcome.deleted && outcome.remainingPlayerIds.length > 0) {
      sendToClientIds(outcome.remainingPlayerIds, {
        type: 'mp:player:left',
        roomId: outcome.roomId,
        clientId: departedClientId,
      });
      if (outcome.systemMessage) {
        sendToClientIds(outcome.remainingPlayerIds, {
          type: 'mp:chat:message',
          message: outcome.systemMessage,
        });
      }
      const updated = roomManager.getRoomDetail(outcome.roomId);
      if (updated) {
        sendToClientIds(outcome.remainingPlayerIds, {
          type: 'mp:room:summary',
          summary: updated.summary,
        });
      }
    }
    broadcastRoomsList();
  }

  function leaveRoomAndNotify(clientId: string): void {
    const outcome = roomManager.leaveRoom(clientId);
    notifyRoomLeave(outcome, clientId);
  }

  function broadcastAllClients(payload: Record<string, unknown>): void {
    const serialized = JSON.stringify(payload);
    for (const c of clients.values()) {
      if (c.ws.readyState === WebSocket.OPEN) {
        c.ws.send(serialized);
      }
    }
  }

  function broadcastDevClients(payload: Record<string, unknown>): void {
    const serialized = JSON.stringify(payload);
    for (const c of clients.values()) {
      if (c.ws.readyState !== WebSocket.OPEN || !c.accountId) continue;
      const acc = accountStore.getAccountById(c.accountId);
      if (acc && isDeveloperAccount(acc)) {
        c.ws.send(serialized);
      }
    }
  }

  function kickAllActiveMatchesForUpdate(): void {
    for (const clientId of [...waitingQueue]) {
      removeFromQueue(clientId);
    }
    for (const [clientId, client] of clients.entries()) {
      if (client.queueTimer) {
        clearTimeout(client.queueTimer);
        client.queueTimer = null;
      }
      client.matchId = null;
      const roomOutcome = roomManager.leaveRoom(clientId);
      if (roomOutcome) {
        sendJson(client.ws, { type: 'mp:room:left', roomId: roomOutcome.roomId });
      }
    }
    matches.clear();
    broadcastRoomsList();
  }

  function isRequestFromDevAccount(req: express.Request): boolean {
    const token = extractBearerToken(req);
    const claims = accountStore.verifySessionToken(token);
    if (!claims) return false;
    const account = accountStore.getAccountById(claims.accountId);
    return Boolean(account && isDeveloperAccount(account));
  }

  function requireDevAccount(req: express.Request, res: express.Response) {
    const token = extractBearerToken(req);
    const claims = accountStore.verifySessionToken(token);
    if (!claims) {
      res.status(401).json({ error: 'Developer session required.' });
      return null;
    }
    const account = accountStore.getAccountById(claims.accountId);
    if (!account || !isDeveloperAccount(account)) {
      res.status(403).json({ error: 'Access restricted to authorized developer account.' });
      return null;
    }
    return account;
  }

  function verifyServerDevSecondCode(rawCode: unknown): boolean {
    return accountStore.verifyDevSecondCode(rawCode);
  }

  function requireDevWithPasscode(req: express.Request, res: express.Response) {
    const account = requireDevAccount(req, res);
    if (!account) return null;
    if (!accountStore.getDevSecondCodeStatus().configured) {
      res.status(403).json({
        error: 'Secondary Developer Studio passcode is not configured yet.',
        needsSecondCodeClaim: true,
      });
      return null;
    }
    const headerCode = req.headers['x-dev-passcode'];
    const bodyCode =
      req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>).secondCode : undefined;
    const rawCode = typeof headerCode === 'string' ? headerCode : bodyCode;
    if (!verifyServerDevSecondCode(rawCode)) {
      res.status(403).json({ error: 'Invalid secondary Developer Studio passcode.' });
      return null;
    }
    return account;
  }

  let onSqlCacheInvalidate: ((itemId?: string) => void) | null = null;
  let sqlHydratedOnce = false;
  let sqlHydrationPromise: Promise<boolean> | null = null;
  let sqlPersistQueue: Promise<void> = Promise.resolve();
  let lastSqlPublicConfigHash = '';
  const lastSqlItemHashes = new Map<string, string>();
  const lastRawAssetStatKeys = new Map<string, string>();
  const knownSqlCatalogItemIds = new Set<string>();
  const knownSqlRawAssetIds = new Set<string>();
  let lastSqlAccountsHash = '';
  let lastSqlAuthMetaHash = '';

  function sha1Hex(input: string | Buffer): string {
    return crypto.createHash('sha1').update(input).digest('hex');
  }

  function decodeRawAssetRowBuffer(
    row: { itemId: string; data: Record<string, unknown>; chunkRefs: string[] },
    chunksMap: Record<string, string>
  ): Buffer | null {
    const inlineB64 = typeof row.data?.payloadBase64 === 'string' ? row.data.payloadBase64 : '';
    const chunkCount =
      typeof row.data?.__chunkCount === 'number'
        ? row.data.__chunkCount
        : row.chunkRefs.length;
    const base64Str =
      inlineB64 ||
      (chunkCount > 0 ? reassembleChunksSync(row.itemId, 0, chunkCount, chunksMap) : '');
    if (!base64Str) return null;
    try {
      return Buffer.from(base64Str, 'base64');
    } catch {
      return null;
    }
  }

  async function restoreRawAssetFromSqlIfMissing(
    safeFilename: string,
    targetPath: string
  ): Promise<boolean> {
    if (!isSqlConfigured()) return false;
    try {
      const rawItemId = toCloudStudioItemId('rawAsset', safeFilename);
      const row = await getDevStudioItemSql(rawItemId);
      if (!row || row.deleted || row.kind !== 'rawAsset') return false;
      const chunkRows =
        row.chunkRefs.length > 0 ? await getDevStudioChunksByParentSql(rawItemId) : [];
      const chunksMap: Record<string, string> = {};
      for (const ch of chunkRows) {
        chunksMap[ch.chunkId] = ch.data;
      }
      const buf = decodeRawAssetRowBuffer(row, chunksMap);
      if (!buf) return false;
      const dir = path.dirname(targetPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const tmp = `${targetPath}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, targetPath);
      try {
        const st = fs.statSync(targetPath);
        lastRawAssetStatKeys.set(safeFilename, `${st.size}:${Math.round(st.mtimeMs)}`);
        lastSqlItemHashes.set(rawItemId, `stat:${st.size}:${buf.length}`);
        knownSqlRawAssetIds.add(rawItemId);
      } catch {
        // ignore stat error
      }
      return true;
    } catch (err) {
      console.error(`[CloudSQL] Failed restoring raw asset ${safeFilename}:`, err);
      return false;
    }
  }

  async function hydrateServerStateFromCloudSql(): Promise<boolean> {
    if (!isSqlConfigured()) return false;
    if (sqlHydrationPromise) return sqlHydrationPromise;

    sqlHydrationPromise = (async () => {
      try {
        const [publicConfigRow, itemRows, accountsBackupRow, authMetaBackupRow] =
          await Promise.all([
            getDevStudioPublicConfigSql(),
            listDevStudioItemsSql(),
            getDevStudioBackupSql('accounts'),
            getDevStudioBackupSql('auth-meta'),
          ]);

        if (
          authMetaBackupRow &&
          Array.isArray(authMetaBackupRow.accounts) &&
          authMetaBackupRow.accounts[0]
        ) {
          await accountStore.importAuthMetaIfUnset(authMetaBackupRow.accounts[0]);
          lastSqlAuthMetaHash = sha1Hex(canonicalJsonStringify(authMetaBackupRow.accounts[0]));
        }

        if (
          accountsBackupRow &&
          Array.isArray(accountsBackupRow.accounts) &&
          accountsBackupRow.accounts.length > 0
        ) {
          await accountStore.importAccountBackups(accountsBackupRow.accounts, {
            onlyInsertMissingOrEmptyExisting: true,
          });
          lastSqlAccountsHash = sha1Hex(canonicalJsonStringify(accountsBackupRow.accounts));
        }

        const activeRows = itemRows.filter((r) => !r.deleted);
        const parentIdsNeedingChunks = activeRows
          .filter((r) => Array.isArray(r.chunkRefs) && r.chunkRefs.length > 0)
          .map((r) => r.itemId);
        const allChunks =
          parentIdsNeedingChunks.length > 0
            ? await getDevStudioChunksByParentIdsSql(parentIdsNeedingChunks)
            : [];
        const chunksByParent = new Map<string, Record<string, string>>();
        for (const ch of allChunks) {
          let map = chunksByParent.get(ch.parentItemId);
          if (!map) {
            map = {};
            chunksByParent.set(ch.parentItemId, map);
          }
          map[ch.chunkId] = ch.data;
        }

        const assetsDir = devStudioStore.getAssetsDir();
        for (const row of activeRows) {
          if (row.kind === 'rawAsset') {
            knownSqlRawAssetIds.add(row.itemId);
            const rawName = String(row.itemKey || row.data?.filename || '');
            const safeFilename = path.basename(rawName);
            const targetPath = resolveConfinedAssetPath(safeFilename);
            if (!targetPath) continue;
            const itemChunks = chunksByParent.get(row.itemId) ?? {};
            const expectedLen =
              typeof row.data?.byteLength === 'number' ? row.data.byteLength : -1;
            const needsWrite =
              !fs.existsSync(targetPath) ||
              (expectedLen >= 0 && fs.statSync(targetPath).size !== expectedLen);
            if (needsWrite) {
              const buf = decodeRawAssetRowBuffer(row, itemChunks);
              if (buf) {
                if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true });
                const tmp = `${targetPath}.${crypto.randomUUID()}.tmp`;
                fs.writeFileSync(tmp, buf);
                fs.renameSync(tmp, targetPath);
              }
            }
            if (fs.existsSync(targetPath)) {
              const st = fs.statSync(targetPath);
              lastRawAssetStatKeys.set(safeFilename, `${st.size}:${Math.round(st.mtimeMs)}`);
              lastSqlItemHashes.set(
                row.itemId,
                typeof row.data?.sha1 === 'string' ? row.data.sha1 : `${st.size}`
              );
            }
          } else if (CATALOG_STUDIO_ITEM_KINDS.has(row.kind)) {
            knownSqlCatalogItemIds.add(row.itemId);
          }
        }

        const hasActiveCatalogItems = activeRows.some((r) =>
          CATALOG_STUDIO_ITEM_KINDS.has(r.kind)
        );

        let hydratedStudioFromSql = false;
        if (publicConfigRow || hasActiveCatalogItems) {
          const publicPayload: Record<string, unknown> = publicConfigRow
            ? {
                ...publicConfigRow.publicConfig,
                ownerUid: publicConfigRow.ownerUid,
                version: publicConfigRow.version,
                clientUpdatedAt: publicConfigRow.clientUpdatedAt,
                catalogItemIds: publicConfigRow.catalogItemIds,
                createdAt: publicConfigRow.createdAt.toISOString(),
                updatedAt: publicConfigRow.updatedAt.toISOString(),
              }
            : {};
          const reconstructedState: DevStudioState = createBaseStudioStateFromPublicData(publicPayload);
          if (publicConfigRow?.clientUpdatedAt) {
            reconstructedState.updatedAt = publicConfigRow.clientUpdatedAt;
          } else if (publicConfigRow?.updatedAt) {
            reconstructedState.updatedAt = publicConfigRow.updatedAt.toISOString();
          }

          for (const row of activeRows) {
            if (!CATALOG_STUDIO_ITEM_KINDS.has(row.kind)) continue;
            const itemChunks = chunksByParent.get(row.itemId) ?? {};
            const hydratedData = hydrateCatalogItemSync(
              row.itemId,
              row.kind as CatalogStudioItemKind,
              row.data,
              itemChunks
            );
            if (hydratedData) {
              applyHydratedItemToState(reconstructedState, row.kind, row.itemKey, hydratedData);
            }
          }

          if (hasNonDefaultDevStudioContent(reconstructedState)) {
            const hydrateRes = await devStudioStore.hydrateFromCloud(reconstructedState);
            hydratedStudioFromSql = hydrateRes.hydrated;
            if (hydrateRes.serverNewerThanCloud) {
              void persistDevStudioToCloudSql({ includeAccounts: true });
            }
          } else if (hasNonDefaultDevStudioContent(devStudioStore.getStudioState())) {
            void persistDevStudioToCloudSql({ includeAccounts: true });
          }
        } else {
          const localHasContent = hasNonDefaultDevStudioContent(devStudioStore.getStudioState());
          const hasLocalAccounts = accountStore.listAllAccounts().length > 0;
          if (localHasContent || hasLocalAccounts) {
            void persistDevStudioToCloudSql({ includeAccounts: true });
          }
        }

        if (hydratedStudioFromSql) {
          console.log('[CloudSQL] Hydrated Developer Studio & assets from PostgreSQL.');
        }
        sqlHydratedOnce = true;
        return true;
      } catch (err) {
        console.error('[CloudSQL] Startup hydration failed (will retry lazily):', err);
        return false;
      } finally {
        sqlHydrationPromise = null;
      }
    })();

    return sqlHydrationPromise;
  }

  async function ensureHydratedFromCloudSql(): Promise<void> {
    if (sqlHydratedOnce || !isSqlConfigured()) return;
    await hydrateServerStateFromCloudSql();
  }

  async function runPersistAccountsAndAuthMetaNow(): Promise<void> {
    if (!isSqlConfigured()) return;
    const nowIso = new Date().toISOString();
    const accountsList = accountStore.exportAllAccountBackups();
    const accountsHash = sha1Hex(canonicalJsonStringify(accountsList));
    if (accountsHash !== lastSqlAccountsHash && accountsList.length > 0) {
      await upsertDevStudioBackupSql({
        backupId: 'accounts',
        ownerUid: 'server-sync',
        accounts: accountsList as unknown as Record<string, unknown>[],
        clientUpdatedAt: nowIso,
      });
      lastSqlAccountsHash = accountsHash;
    }

    const authMeta = accountStore.exportAuthMeta() as unknown as Record<string, unknown>;
    const authMetaHash = sha1Hex(canonicalJsonStringify(authMeta));
    if (authMetaHash !== lastSqlAuthMetaHash) {
      await upsertDevStudioBackupSql({
        backupId: 'auth-meta',
        ownerUid: 'server-sync',
        accounts: [authMeta],
        clientUpdatedAt: nowIso,
      });
      lastSqlAuthMetaHash = authMetaHash;
    }
  }

  function persistAccountsAndAuthMetaToCloudSql(): Promise<void> {
    if (!isSqlConfigured()) return Promise.resolve();
    const job = sqlPersistQueue
      .catch(() => void 0)
      .then(() => runPersistAccountsAndAuthMetaNow())
      .catch((err) => {
        console.error('[CloudSQL] Account backup persist error:', err);
      });
    sqlPersistQueue = job;
    return job;
  }

  function persistDevStudioToCloudSql(
    options: {
      wipeMeshesFirst?: boolean;
      includeAccounts?: boolean;
      rawAssetFilenames?: string[];
      force?: boolean;
    } = {}
  ): Promise<void> {
    if (!isSqlConfigured()) return Promise.resolve();
    const job = sqlPersistQueue
      .catch(() => void 0)
      .then(async () => {
        if (!options.wipeMeshesFirst) {
          await ensureHydratedFromCloudSql();
        } else {
          await wipeDevStudioMeshesSql();
          lastSqlItemHashes.clear();
          lastRawAssetStatKeys.clear();
          knownSqlCatalogItemIds.clear();
          knownSqlRawAssetIds.clear();
          lastSqlPublicConfigHash = '';
          onSqlCacheInvalidate?.();
        }

        const fullState = devStudioStore.exportFullStateForCloudSnapshot();
        const catalogItems = extractStudioItemsForCloud(fullState);
        const catalogItemIds = catalogItems.map((it) => it.itemId);
        const activeCatalogSet = new Set(catalogItemIds);
        const nowIso = fullState.updatedAt || new Date().toISOString();

        for (const item of catalogItems) {
          const itemDigest = sha1Hex(
            `${item.kind}|${item.itemKey}|${canonicalJsonStringify(item.data)}|${item.chunks
              .map((c) => sha1Hex(c.data))
              .join(',')}`
          );
          if (!options.force && lastSqlItemHashes.get(item.itemId) === itemDigest) {
            knownSqlCatalogItemIds.add(item.itemId);
            continue;
          }
          if (item.chunks.length > 0) {
            await upsertDevStudioChunksBatchSql(
              item.chunks.map((c) => ({
                chunkId: c.chunkId,
                parentItemId: item.itemId,
                ownerUid: 'server-sync',
                chunkIndex: c.index,
                data: c.data,
              }))
            );
          }
          await upsertDevStudioItemSql({
            itemId: item.itemId,
            ownerUid: 'server-sync',
            kind: item.kind,
            itemKey: item.itemKey,
            data: item.data,
            chunkRefs: item.chunks.map((c) => c.chunkId).slice(0, 128),
            deleted: false,
            clientUpdatedAt: nowIso,
          });
          lastSqlItemHashes.set(item.itemId, itemDigest);
          knownSqlCatalogItemIds.add(item.itemId);
          onSqlCacheInvalidate?.(item.itemId);
        }

        for (const prevId of [...knownSqlCatalogItemIds]) {
          if (!activeCatalogSet.has(prevId)) {
            await deleteDevStudioItemSql(prevId);
            knownSqlCatalogItemIds.delete(prevId);
            lastSqlItemHashes.delete(prevId);
            onSqlCacheInvalidate?.(prevId);
          }
        }

        // Persist raw binary files in data/dev-assets/ so /api/dev/assets/* always survives resets
        const assetsDir = devStudioStore.getAssetsDir();
        const candidateFiles = new Set<string>(collectReferencedDevAssetFilenames(fullState));
        for (const fn of options.rawAssetFilenames ?? []) {
          const clean = path.basename(String(fn || ''));
          if (clean && !clean.startsWith('.')) candidateFiles.add(clean);
        }
        if (fs.existsSync(assetsDir)) {
          try {
            for (const entry of fs.readdirSync(assetsDir)) {
              if (!entry || entry.startsWith('.')) continue;
              candidateFiles.add(entry);
            }
          } catch {
            // ignore readdir failure
          }
        }

        const activeRawIds = new Set<string>();
        for (const filename of candidateFiles) {
          const resolved = resolveConfinedAssetPath(filename);
          if (!resolved || !fs.existsSync(resolved)) continue;
          let st: fs.Stats;
          try {
            st = fs.statSync(resolved);
          } catch {
            continue;
          }
          if (!st.isFile() || st.size > 64 * 1024 * 1024) continue;
          const rawItemId = toCloudStudioItemId('rawAsset', filename);
          activeRawIds.add(rawItemId);
          knownSqlRawAssetIds.add(rawItemId);
          const statKey = `${st.size}:${Math.round(st.mtimeMs)}`;
          if (!options.force && lastRawAssetStatKeys.get(filename) === statKey) {
            continue;
          }
          const buf = fs.readFileSync(resolved);
          const fileSha1 = sha1Hex(buf);
          if (!options.force && lastSqlItemHashes.get(rawItemId) === fileSha1) {
            lastRawAssetStatKeys.set(filename, statKey);
            continue;
          }
          const b64 = buf.toString('base64');
          const chunks =
            b64.length > 24_000 ? splitPayloadToChunks(rawItemId, 0, b64) : [];
          if (chunks.length > 0) {
            await upsertDevStudioChunksBatchSql(
              chunks.map((c) => ({
                chunkId: c.chunkId,
                parentItemId: rawItemId,
                ownerUid: 'server-sync',
                chunkIndex: c.index,
                data: c.data,
              }))
            );
          }
          await upsertDevStudioItemSql({
            itemId: rawItemId,
            ownerUid: 'server-sync',
            kind: 'rawAsset',
            itemKey: filename.slice(0, 128),
            data: {
              filename,
              encoding: 'base64',
              byteLength: st.size,
              sha1: fileSha1,
              ...(chunks.length > 0
                ? { __partIndex: 0, __chunkCount: chunks.length }
                : { payloadBase64: b64 }),
            },
            chunkRefs: chunks.map((c) => c.chunkId).slice(0, 128),
            deleted: false,
            clientUpdatedAt: nowIso,
          });
          lastRawAssetStatKeys.set(filename, statKey);
          lastSqlItemHashes.set(rawItemId, fileSha1);
        }

        if (sqlHydratedOnce) {
          for (const prevRawId of [...knownSqlRawAssetIds]) {
            if (!activeRawIds.has(prevRawId)) {
              await deleteDevStudioItemSql(prevRawId);
              knownSqlRawAssetIds.delete(prevRawId);
              lastSqlItemHashes.delete(prevRawId);
            }
          }
        }

        const fullPublicFields = buildCloudPublicConfigFields(
          'server-sync',
          fullState,
          catalogItemIds,
          null,
          null
        );
        const {
          ownerUid: _ownerUid,
          version: pubVersion,
          clientUpdatedAt: pubClientUpdatedAt,
          catalogItemIds: pubCatalogIds,
          createdAt: _createdAt,
          updatedAt: _updatedAt,
          ...publicConfigObj
        } = fullPublicFields;
        const pubDigest = sha1Hex(
          canonicalJsonStringify({
            version: pubVersion,
            publicConfigObj,
            pubCatalogIds,
          })
        );
        if (options.force || pubDigest !== lastSqlPublicConfigHash) {
          await upsertDevStudioPublicConfigSql({
            ownerUid: 'server-sync',
            version: typeof pubVersion === 'number' ? pubVersion : 1,
            clientUpdatedAt:
              typeof pubClientUpdatedAt === 'string' ? pubClientUpdatedAt : nowIso,
            publicConfig: publicConfigObj,
            catalogItemIds: Array.isArray(pubCatalogIds)
              ? (pubCatalogIds as string[])
              : [],
          });
          lastSqlPublicConfigHash = pubDigest;
          onSqlCacheInvalidate?.();
        }

        if (options.includeAccounts !== false) {
          await runPersistAccountsAndAuthMetaNow();
        }
      })
      .catch((err) => {
        console.error('[CloudSQL] Dev Studio write-through failed:', err);
      });
    sqlPersistQueue = job;
    return job;
  }

  async function syncAccountsToStudioState(
    options: { persistSql?: boolean } = {}
  ) {
    const nextState = await devStudioStore.syncAccountsSnapshot(
      accountStore.exportAllAccountBackups()
    );
    if (options.persistSql !== false) {
      await persistDevStudioToCloudSql({ includeAccounts: true });
    }
    return nextState;
  }

  function resolveConfinedAssetPath(filenameRaw: unknown): string | null {
    const safeFilename = path.basename(String(filenameRaw || ''));
    if (!safeFilename || safeFilename.startsWith('.')) {
      return null;
    }
    const baseDir = path.resolve(devStudioStore.getAssetsDir());
    const resolved = path.resolve(baseDir, safeFilename);
    if (!resolved.startsWith(baseDir + path.sep)) {
      return null;
    }
    return resolved;
  }

  function getPresenceSnapshot() {
    return {
      activePlayers: clients.size,
      waitingInQueue: waitingQueue.length,
      activeMatches: matches.size,
    };
  }

  function broadcastPresence(): void {
    const snap = getPresenceSnapshot();
    const msg = JSON.stringify({
      type: 'presence:update',
      ...snap,
    });
    for (const c of clients.values()) {
      if (c.ws.readyState === WebSocket.OPEN) {
        c.ws.send(msg);
      }
    }
  }

  function getOnlineSessionCountsByAccountId(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const c of clients.values()) {
      if (c.accountId && c.ws.readyState === WebSocket.OPEN) {
        counts.set(c.accountId, (counts.get(c.accountId) ?? 0) + 1);
      }
    }
    return counts;
  }

  function pushAccountUpdateToSessions(account: PlayerAccountPublic): void {
    const payload = JSON.stringify({
      type: 'account:updated',
      account,
    });
    for (const c of clients.values()) {
      if (c.accountId === account.id && c.ws.readyState === WebSocket.OPEN) {
        c.ws.send(payload);
      }
    }
  }

  function kickAccountSessions(accountId: string, reason: string, banned = false): number {
    let kickedCount = 0;
    for (const [cid, c] of [...clients.entries()]) {
      if (c.accountId !== accountId) continue;
      kickedCount += 1;
      removeFromQueue(cid);
      cleanupMatchForClient(cid, true);
      leaveRoomAndNotify(cid);
      sendJson(c.ws, {
        type: banned ? 'account:banned' : 'account:kicked',
        reason,
      });
      clients.delete(cid);
      try {
        c.ws.close(banned ? 1008 : 4001, reason.slice(0, 120));
      } catch {
        // ignore close failure
      }
    }
    if (kickedCount > 0) {
      broadcastPresence();
    }
    return kickedCount;
  }

  function removeFromQueue(clientId: string): void {
    const idx = waitingQueue.indexOf(clientId);
    if (idx !== -1) {
      waitingQueue.splice(idx, 1);
    }
    const client = clients.get(clientId);
    if (client?.queueTimer) {
      clearTimeout(client.queueTimer);
      client.queueTimer = null;
    }
  }

  function cleanupMatchForClient(clientId: string, notifyDisconnect: boolean): void {
    const client = clients.get(clientId);
    const matchId = client?.matchId;
    if (!matchId) return;
    if (client) client.matchId = null;

    const match = matches.get(matchId);
    if (!match) return;
    const otherId = match.p1Id === clientId ? match.p2Id : match.p1Id;
    const other = clients.get(otherId);
    if (other) {
      other.matchId = null;
      if (notifyDisconnect && !match.finished) {
        sendJson(other.ws, {
          type: 'ds:opponent:left',
          matchId,
        });
      }
    }
    matches.delete(matchId);
  }

  function matchWithBot(clientId: string): void {
    const client = clients.get(clientId);
    if (!client) return;
    removeFromQueue(clientId);
    cleanupMatchForClient(clientId, false);

    const bot = BOT_PROFILES[Math.floor(Math.random() * BOT_PROFILES.length)];
    const matchId = `bot-${crypto.randomUUID()}`;
    sendJson(client.ws, {
      type: 'ds:match:found',
      matchId,
      opponentType: 'bot',
      role: 'p1',
      serverNowMs: Date.now(),
      countdownMs: DRAG_COUNTDOWN_MS,
      opponent: bot,
    });
    broadcastPresence();
  }

  function pairPlayers(p1Id: string, p2Id: string): void {
    const p1 = clients.get(p1Id);
    const p2 = clients.get(p2Id);
    if (!p1 || !p2 || p1.id === p2.id) return;

    removeFromQueue(p1Id);
    removeFromQueue(p2Id);
    cleanupMatchForClient(p1Id, false);
    cleanupMatchForClient(p2Id, false);

    const matchId = `pvp-${crypto.randomUUID()}`;
    const startAtMs = Date.now() + DRAG_COUNTDOWN_MS;
    const match: PvPMatch = {
      id: matchId,
      p1Id,
      p2Id,
      falseStarts: { [p1Id]: 0, [p2Id]: 0 },
      finished: false,
      startAtMs,
    };
    matches.set(matchId, match);
    p1.matchId = matchId;
    p2.matchId = matchId;

    const nowMs = Date.now();
    sendJson(p1.ws, {
      type: 'ds:match:found',
      matchId,
      opponentType: 'player',
      role: 'p1',
      serverNowMs: nowMs,
      countdownMs: DRAG_COUNTDOWN_MS,
      opponent: { ...p2.bikePreview, name: p2.playerName },
    });
    sendJson(p2.ws, {
      type: 'ds:match:found',
      matchId,
      opponentType: 'player',
      role: 'p2',
      serverNowMs: nowMs,
      countdownMs: DRAG_COUNTDOWN_MS,
      opponent: { ...p1.bikePreview, name: p1.playerName },
    });
    broadcastPresence();
  }

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, ...getPresenceSnapshot(), betaStatus: accountStore.getBetaStatus() });
  });

  app.get('/api/presence', (_req, res) => {
    res.json(getPresenceSnapshot());
  });

  app.get('/api/multiplayer/rooms', (_req, res) => {
    res.json({ rooms: roomManager.listRooms() });
  });

  app.get('/api/beta/status', (_req, res) => {
    res.json(accountStore.getBetaStatus());
  });

  app.post('/api/auth/register', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const result = await accountStore.registerAccount({
      username: body.username,
      password: body.password,
      customBetaCode: body.customBetaCode,
    });
    if (!result.ok) {
      res.status(result.status).json({
        error: result.error,
        betaStatus: result.betaStatus,
        ...(result.needsDevClaim ? { needsDevClaim: true } : {}),
      });
      return;
    }
    void persistAccountsAndAuthMetaToCloudSql();
    res.status(201).json({
      token: result.token,
      account: result.account,
      accountBackup: result.accountBackup,
      betaStatus: result.betaStatus,
    });
  });

  app.post('/api/auth/claim-dev', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const result = await accountStore.claimDevAccount({
      username: body.username,
      betaCode: body.betaCode,
      password: body.password,
      confirmPassword: body.confirmPassword,
    });
    if (!result.ok) {
      res.status(result.status).json({
        error: result.error,
        betaStatus: result.betaStatus,
        ...(result.needsDevClaim ? { needsDevClaim: true } : {}),
      });
      return;
    }
    void persistAccountsAndAuthMetaToCloudSql();
    res.status(201).json({
      token: result.token,
      account: result.account,
      accountBackup: result.accountBackup,
      betaStatus: result.betaStatus,
    });
  });

  app.post('/api/auth/login', (req, res) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const result = accountStore.loginAccount({
      username: body.username,
      password: body.password,
      betaCode: body.betaCode,
      deviceBackup: body.deviceBackup,
    });
    if (!result.ok) {
      res.status(result.status).json({
        error: result.error,
        betaStatus: result.betaStatus,
        ...(result.needsDevClaim ? { needsDevClaim: true } : {}),
        ...(result.banned ? { banned: true, bannedReason: result.bannedReason ?? null } : {}),
      });
      return;
    }
    res.json({
      token: result.token,
      account: result.account,
      accountBackup: result.accountBackup,
      betaStatus: result.betaStatus,
    });
  });

  app.post('/api/auth/restore', async (req, res) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const studioSnapshot = devStudioStore.getStudioState();
    const result = await accountStore.restoreFromDeviceBackup({
      accountBackup: body.accountBackup,
      localProgression: body.localProgression,
      localBestScore: body.localBestScore,
      bikeConfig: body.bikeConfig,
      categoryBuilds: body.categoryBuilds,
      stockLimits: studioSnapshot.stockLimits,
    });
    if (!result.ok) {
      res.status(result.status).json({
        error: result.error,
        betaStatus: result.betaStatus,
        ...(result.needsDevClaim ? { needsDevClaim: true } : {}),
        ...(result.banned ? { banned: true, bannedReason: result.bannedReason ?? null } : {}),
      });
      return;
    }
    void persistAccountsAndAuthMetaToCloudSql();
    res.json({
      token: result.token,
      account: result.account,
      accountBackup: result.accountBackup,
      betaStatus: result.betaStatus,
    });
  });

  app.get('/api/auth/me', (req, res) => {
    const token = extractBearerToken(req);
    const claims = accountStore.verifySessionToken(token);
    if (!claims) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const found = accountStore.getAccountWithBackupById(claims.accountId);
    if (!found) {
      res.status(401).json({ error: 'Account not found.' });
      return;
    }
    if (found.account.banned && !isDeveloperAccount(found.account)) {
      const reason = found.account.bannedReason || 'Account banned by administrator.';
      res.status(403).json({
        error: `Account banned: ${reason}`,
        banned: true,
        bannedReason: reason,
      });
      return;
    }
    const refreshedToken = accountStore.createSessionToken(found.account);
    res.json({
      token: refreshedToken,
      account: found.account,
      accountBackup: found.accountBackup,
      betaStatus: accountStore.getBetaStatus(),
    });
  });

  app.put('/api/account/beta-code', async (req, res) => {
    const token = extractBearerToken(req);
    const claims = accountStore.verifySessionToken(token);
    if (!claims) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const existing = accountStore.getAccountById(claims.accountId);
    if (!existing) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }
    if (existing.banned && !isDeveloperAccount(existing)) {
      const reason = existing.bannedReason || 'Account banned by administrator.';
      res.status(403).json({ error: `Account banned: ${reason}`, banned: true, bannedReason: reason });
      return;
    }
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const result = await accountStore.updateBetaCode(claims.accountId, body.customBetaCode);
    if (!result.ok) {
      res.status(result.status).json({
        error: result.error,
        betaStatus: result.betaStatus,
      });
      return;
    }
    void persistAccountsAndAuthMetaToCloudSql();
    res.json({
      token: result.token,
      account: result.account,
      accountBackup: result.accountBackup,
      betaStatus: result.betaStatus,
    });
  });

  app.put('/api/account/progress', async (req, res) => {
    const token = extractBearerToken(req);
    const claims = accountStore.verifySessionToken(token);
    if (!claims) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const existing = accountStore.getAccountById(claims.accountId);
    if (!existing) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }
    const isDev = isDeveloperAccount(existing);
    if (existing.banned && !isDev) {
      const reason = existing.bannedReason || 'Account banned by administrator.';
      res.status(403).json({ error: `Account banned: ${reason}`, banned: true, bannedReason: reason });
      return;
    }

    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawProg =
      body.progression && typeof body.progression === 'object'
        ? (body.progression as Record<string, unknown>)
        : null;
    if (rawProg && !isDev) {
      const studioSnapshot = devStudioStore.getStudioState();
      const dupLimited = findDuplicateLimitedBikes(
        rawProg.ownedItems,
        studioSnapshot.stockLimits,
        rawProg.itemCounts
      );
      if (dupLimited.length > 0) {
        const bannedRes = await accountStore.autoBanForDuplicateLimitedBikes(
          claims.accountId,
          dupLimited
        );
        const reason =
          bannedRes?.reason ||
          `Auto-banned: possessed more than 1 of limited bike (${dupLimited.join(', ')}).`;
        kickAccountSessions(claims.accountId, reason, true);
        res.status(403).json({
          error: `Account banned: ${reason}`,
          banned: true,
          bannedReason: reason,
        });
        return;
      }
    }

    const updated = await accountStore.saveAccountProgress(claims.accountId, {
      progression: body.progression as Record<string, unknown> | undefined,
      bestScore: typeof body.bestScore === 'number' ? body.bestScore : undefined,
      bikeConfig: body.bikeConfig as Record<string, unknown> | undefined,
      categoryBuilds: body.categoryBuilds as Record<string, unknown> | undefined,
    });
    if (!updated) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }
    void persistAccountsAndAuthMetaToCloudSql();
    const found = accountStore.getAccountWithBackupById(claims.accountId);
    res.json({
      account: updated,
      ...(found ? { accountBackup: found.accountBackup } : {}),
    });
  });

  app.post('/api/shop/purchase', async (req, res) => {
    const token = extractBearerToken(req);
    const claims = accountStore.verifySessionToken(token);
    if (!claims) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    const account = accountStore.getAccountById(claims.accountId);
    if (!account) {
      res.status(401).json({ error: 'Account not found.' });
      return;
    }
    const isDev = isDeveloperAccount(account);
    if (account.banned && !isDev) {
      const reason = account.bannedReason || 'Account banned by administrator.';
      res.status(403).json({ error: `Account banned: ${reason}`, banned: true, bannedReason: reason });
      return;
    }

    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const itemId = typeof body.itemId === 'string' ? body.itemId.trim().slice(0, 120) : '';
    if (!itemId) {
      res.status(400).json({ error: 'Missing itemId.' });
      return;
    }

    const studioPublic = devStudioStore.getPublicState(isDev);
    const catalogItem = studioPublic.catalogItems.find((item) => item.id === itemId);
    if (!catalogItem) {
      res.status(404).json({ error: 'Catalog item not found.' });
      return;
    }
    if (
      !isCatalogItemAvailableForUser(
        studioPublic.availability,
        itemId,
        isDev,
        itemId.startsWith('bike:dev:') ? false : true
      )
    ) {
      res.status(403).json({ error: 'This item is currently unavailable.' });
      return;
    }

    const stockLimit = Number(studioPublic.stockLimits?.[itemId] ?? 0);
    const alreadyOwned = account.progression.ownedItems.includes(itemId);
    if (!isDev && stockLimit > 0 && alreadyOwned) {
      const bannedRes = await accountStore.autoBanForDuplicateLimitedBikes(account.id, [itemId]);
      const reason =
        bannedRes?.reason ||
        `Auto-banned: possessed more than 1 of limited bike (${itemId}).`;
      kickAccountSessions(account.id, reason, true);
      res.status(403).json({
        error: `Account banned: ${reason}`,
        banned: true,
        bannedReason: reason,
      });
      return;
    }

    const serverPrice = Math.max(0, Math.round(Number(catalogItem.price) || 0));
    const purchaseRes = purchaseCatalogItem(account.progression, itemId, serverPrice);
    if (!purchaseRes.ok) {
      res.status(400).json({ error: purchaseRes.error });
      return;
    }

    let claimedStock = false;
    if (stockLimit > 0 && !alreadyOwned && !isDev) {
      const claimRes = await devStudioStore.claimLimitedItemStock(itemId);
      if (!claimRes.ok) {
        res.status(409).json({ error: claimRes.error, soldOut: true });
        return;
      }
      claimedStock = true;
    }

    const updated = await accountStore.saveAccountProgress(account.id, {
      progression: purchaseRes.nextProgression,
    });
    if (!updated) {
      res.status(404).json({ error: 'Account not found.' });
      return;
    }
    await syncAccountsToStudioState();
    const playerPublic = devStudioStore.getPublicState(false);
    const devPublic = devStudioStore.getPublicState(true);
    if (claimedStock) {
      broadcastAllClients({
        type: 'dev:public_state',
        publicState: playerPublic,
      });
    }
    const found = accountStore.getAccountWithBackupById(account.id);
    res.json({
      ok: true,
      account: updated,
      ...(found ? { accountBackup: found.accountBackup } : {}),
      publicState: isDev ? devPublic : playerPublic,
    });
  });

  app.get('/api/leaderboard/ds', (_req, res) => {
    res.json({
      entries: accountStore.getDsLeaderboard(25),
      betaStatus: accountStore.getBetaStatus(),
    });
  });

  // -------------------------------------------------------------------------
  // Maintenance Hold Status & Developer Studio "Bad" Danger Zone API
  // -------------------------------------------------------------------------
  app.get('/api/maintenance/status', (_req, res) => {
    if (
      maintenanceState.active &&
      maintenanceState.phase === 'countdown' &&
      (!maintenanceState.countdownEndsAt || maintenanceState.countdownEndsAt <= Date.now())
    ) {
      clearResumeCountdownTimer();
      maintenanceState = saveMaintenanceState({
        ...maintenanceState,
        active: false,
        phase: 'waiting',
        countdownEndsAt: null,
        updatedAt: new Date().toISOString(),
      });
    }
    res.json({ maintenanceState });
  });

  app.post('/api/dev/bad/reset-meshes', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const reason =
      typeof body.reason === 'string' && body.reason.trim().length > 0
        ? body.reason.trim().slice(0, 240)
        : 'Reloading uploaded bike meshes and assets. Please wait…';

    const resetResult = await devStudioStore.resetAllUploadedMeshes();
    await persistDevStudioToCloudSql({ wipeMeshesFirst: true, includeAccounts: true });
    clearResumeCountdownTimer();
    kickAllActiveMatchesForUpdate();
    maintenanceState = saveMaintenanceState({
      active: true,
      phase: 'waiting',
      reason,
      meshResetEpoch: (maintenanceState.meshResetEpoch || 0) + 1,
      countdownEndsAt: null,
      updatedAt: new Date().toISOString(),
    });
    broadcastAllClients({
      type: 'dev:maintenance_state',
      state: maintenanceState,
    });
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: resetResult.publicState,
    });
    res.json({
      ok: true,
      removedFiles: resetResult.removedFiles,
      maintenanceState,
      studioState: resetResult.state,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.post('/api/dev/bad/start-resume-countdown', (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    if (!maintenanceState.active) {
      res.status(409).json({ error: 'No active maintenance hold to resume.' });
      return;
    }
    maintenanceState = saveMaintenanceState({
      ...maintenanceState,
      active: true,
      phase: 'countdown',
      countdownEndsAt: Date.now() + RESUME_COUNTDOWN_MS,
      updatedAt: new Date().toISOString(),
    });
    scheduleResumeAutoRelease(maintenanceState);
    broadcastAllClients({
      type: 'dev:maintenance_state',
      state: maintenanceState,
    });
    res.json({
      ok: true,
      maintenanceState,
    });
  });

  app.post('/api/dev/bad/wipe-players', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const wiped = await accountStore.wipeAllNonDevPlayerData();
    const studioState = await syncAccountsToStudioState();
    const publicState = devStudioStore.getPublicState(true);
    const playerPublicState = devStudioStore.getPublicState(false);

    for (const c of clients.values()) {
      if (c.accountId && c.accountId !== account.id) {
        sendJson(c.ws, {
          type: 'account:kicked',
          reason: 'All player data was wiped by the administrator. Please sign in again.',
        });
      }
    }
    kickAllActiveMatchesForUpdate();
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: playerPublicState,
    });
    res.json({
      ok: true,
      deletedCount: wiped.deletedCount,
      studioState,
      publicState,
    });
  });

  app.get('/api/dev/bad/export-players', (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    res.json({
      exportedAt: new Date().toISOString(),
      bundleType: 'brakeless-player-data',
      accounts: accountStore.exportAllAccountBackups(),
    });
  });

  app.post('/api/dev/bad/import-players', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const imported = await accountStore.importAccountBackups(body.accounts);
    const studioState = await syncAccountsToStudioState();
    const publicState = devStudioStore.getPublicState(true);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: devStudioStore.getPublicState(false),
    });
    res.json({
      ok: true,
      importedCount: imported.importedCount,
      createdCount: imported.createdCount,
      updatedCount: imported.updatedCount,
      studioState,
      publicState,
    });
  });

  app.get('/api/dev/bad/export-meshes', (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    try {
      res.json(devStudioStore.exportUploadedMeshesBundle());
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : 'Failed to export uploaded meshes.',
      });
    }
  });

  app.post('/api/dev/bad/import-meshes', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    try {
      const imported = await devStudioStore.importUploadedMeshesBundle(req.body);
      await persistDevStudioToCloudSql({ includeAccounts: true });
      broadcastAllClients({
        type: 'dev:public_state',
        publicState: imported.publicState,
      });
      res.json({
        ok: true,
        importedBikes: imported.importedBikes,
        importedWheelsets: imported.importedWheelsets,
        importedParts: imported.importedParts,
        studioState: imported.state,
        publicState: devStudioStore.getPublicState(true),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Failed to import uploaded meshes.',
      });
    }
  });

  // -------------------------------------------------------------------------
  // Developer Studio API (Public read-only availability/version + Kaito-gated tools)
  // -------------------------------------------------------------------------
  app.get('/api/dev/public-state', async (req, res) => {
    await ensureHydratedFromCloudSql();
    const viewerIsDev = isRequestFromDevAccount(req);
    res.json({ publicState: devStudioStore.getPublicState(viewerIsDev) });
  });

  app.get('/api/dev/passcode-status', async (req, res) => {
    await ensureHydratedFromCloudSql();
    const account = requireDevAccount(req, res);
    if (!account) return;
    res.json({
      ok: true,
      ...accountStore.getDevSecondCodeStatus(),
    });
  });

  app.post('/api/dev/claim-passcode', async (req, res) => {
    await ensureHydratedFromCloudSql();
    const account = requireDevAccount(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const result = await accountStore.claimDevSecondCode({
      secondCode: body.secondCode,
      confirmSecondCode: body.confirmSecondCode,
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    res.status(201).json({
      ok: true,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.post('/api/dev/verify', async (req, res) => {
    await ensureHydratedFromCloudSql();
    const account = requireDevAccount(req, res);
    if (!account) return;
    if (!accountStore.getDevSecondCodeStatus().configured) {
      res.status(409).json({
        error: 'Secondary Developer Studio passcode has not been set yet.',
        needsSecondCodeClaim: true,
      });
      return;
    }
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    if (!verifyServerDevSecondCode(body.secondCode)) {
      res.status(403).json({ error: 'Incorrect secondary code. Access denied.' });
      return;
    }
    const studioState = await syncAccountsToStudioState({ persistSql: false });
    res.json({
      ok: true,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.get('/api/dev/studio-state', async (req, res) => {
    await ensureHydratedFromCloudSql();
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const studioState = await syncAccountsToStudioState({ persistSql: false });
    res.json({
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.post('/api/dev/export', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    if (Array.isArray(body.deviceAccountBackups) && body.deviceAccountBackups.length > 0) {
      await accountStore.importAccountBackups(body.deviceAccountBackups, {
        onlyInsertMissingOrEmptyExisting: true,
      });
    }
    const studioState = await syncAccountsToStudioState();
    res.json({
      ok: true,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.post('/api/dev/bikes', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const markUnavailableOnFinish = body.markUnavailableOnFinish !== false;
    const partPrices = sanitizePricingMap(body.partPrices);
    const saved = await devStudioStore.saveCustomBike(body.bike, {
      markUnavailableOnFinish,
      partPrices,
    });
    if (!saved) {
      res.status(400).json({ error: 'Invalid bike payload.' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: devStudioStore.getPublicState(false),
    });
    res.json({
      ok: true,
      bike: saved.bike,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.delete('/api/dev/bikes/:id', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    await devStudioStore.deleteCustomBike(String(req.params.id || ''));
    const studioState = await syncAccountsToStudioState();
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: devStudioStore.getPublicState(false),
    });
    res.json({
      ok: true,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.post('/api/dev/parts', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const saved = await devStudioStore.saveCustomPart(body.part);
    if (!saved) {
      res.status(400).json({ error: 'Invalid custom part payload.' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: devStudioStore.getPublicState(false),
    });
    res.json({
      ok: true,
      part: saved.part,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.delete('/api/dev/parts/:id', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    await devStudioStore.deleteCustomPart(String(req.params.id || ''));
    const studioState = await syncAccountsToStudioState();
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: devStudioStore.getPublicState(false),
    });
    res.json({
      ok: true,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.post('/api/dev/wheelsets', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const saved = await devStudioStore.saveCustomWheelset(body.wheelset);
    if (!saved) {
      res.status(400).json({ error: 'Invalid wheelset payload.' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: devStudioStore.getPublicState(false),
    });
    res.json({
      ok: true,
      wheelset: saved.wheelset,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.delete('/api/dev/wheelsets/:id', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    await devStudioStore.deleteCustomWheelset(String(req.params.id || ''));
    const studioState = await syncAccountsToStudioState();
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: devStudioStore.getPublicState(false),
    });
    res.json({
      ok: true,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.post('/api/dev/stock-bikes', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const partPrices = sanitizePricingMap(body.partPrices);
    const saved = await devStudioStore.saveStockBikeOverride(body.bike, { partPrices });
    if (!saved) {
      res.status(400).json({ error: 'Invalid in-game stock bike payload.' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: devStudioStore.getPublicState(false),
    });
    res.json({
      ok: true,
      bike: saved.bike,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.delete('/api/dev/stock-bikes/:id', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    await devStudioStore.deleteStockBikeOverride(String(req.params.id || ''));
    const studioState = await syncAccountsToStudioState();
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: devStudioStore.getPublicState(false),
    });
    res.json({
      ok: true,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.post('/api/dev/hdris', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    if (Array.isArray(body.hdris)) {
      const savedBatch = await devStudioStore.saveMapHdrisBatch(body.hdris);
      const studioState = await syncAccountsToStudioState();
      const publicForPlayers = devStudioStore.getPublicState(false);
      broadcastAllClients({
        type: 'dev:public_state',
        publicState: publicForPlayers,
      });
      res.json({
        ok: true,
        savedCount: savedBatch.savedCount,
        studioState,
        publicState: devStudioStore.getPublicState(true),
      });
      return;
    }
    const saved = await devStudioStore.saveMapHdri(body.hdri);
    if (!saved) {
      res.status(400).json({ error: 'Invalid HDRI sky map payload.' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    const publicForPlayers = devStudioStore.getPublicState(false);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: publicForPlayers,
    });
    res.json({
      ok: true,
      hdri: saved.hdri,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.delete('/api/dev/hdris/:mapId', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const mapId = String(req.params.mapId || '').trim() as MapId;
    if (!VALID_DEV_MAP_IDS.has(mapId)) {
      res.status(400).json({ error: 'Unknown mapId.' });
      return;
    }
    await devStudioStore.deleteMapHdri(mapId);
    const studioState = await syncAccountsToStudioState();
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: devStudioStore.getPublicState(false),
    });
    res.json({
      ok: true,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.post('/api/dev/artworks', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    if (Array.isArray(body.artworks)) {
      const batchResult = await devStudioStore.saveCustomArtworksBatch(body.artworks);
      if (batchResult.artworks.length === 0) {
        res.status(400).json({ error: 'No valid artworks provided.' });
        return;
      }
      const studioState = await syncAccountsToStudioState();
      const publicForPlayers = devStudioStore.getPublicState(false);
      broadcastAllClients({
        type: 'dev:public_state',
        publicState: publicForPlayers,
      });
      res.json({
        ok: true,
        artworks: batchResult.artworks,
        studioState,
        publicState: devStudioStore.getPublicState(true),
      });
      return;
    }
    const result = await devStudioStore.saveCustomArtwork(req.body);
    if (!result) {
      res.status(400).json({ error: 'Invalid artwork specification' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    const publicForPlayers = devStudioStore.getPublicState(false);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: publicForPlayers,
    });
    res.json({
      ok: true,
      artwork: result.artwork,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.delete('/api/dev/artworks/:id', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const artworkId = String(req.params.id || '').trim();
    if (!artworkId) {
      res.status(400).json({ error: 'Missing artwork id' });
      return;
    }
    const studioState = await devStudioStore.deleteCustomArtwork(artworkId);
    await syncAccountsToStudioState();
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: devStudioStore.getPublicState(false),
    });
    res.json({
      ok: true,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  const sanitizePricingMap = (rawPricing: unknown): Record<string, number> => {
    const out: Record<string, number> = {};
    if (!rawPricing || typeof rawPricing !== 'object' || Array.isArray(rawPricing)) {
      return out;
    }
    for (const [k, v] of Object.entries(rawPricing as Record<string, unknown>)) {
      if (typeof k !== 'string') continue;
      const key = k.trim().slice(0, 128);
      if (!key || key.startsWith('feature:')) continue;
      if (v === null || v === undefined || v === '') continue;
      out[key] = normalizeCatalogPrice(v);
    }
    return out;
  };

  app.put('/api/dev/availability', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawUpdates = body.updates;
    if (!rawUpdates || typeof rawUpdates !== 'object' || Array.isArray(rawUpdates)) {
      res.status(400).json({ error: 'Missing availability updates map.' });
      return;
    }
    const sanitizedUpdates: Record<string, Partial<DevAudienceAvailability> | boolean> = {};
    for (const [k, v] of Object.entries(rawUpdates as Record<string, unknown>)) {
      if (typeof k !== 'string' || !k.trim()) continue;
      const key = k.trim();
      if (typeof v === 'boolean') {
        sanitizedUpdates[key] = v;
      } else if (v && typeof v === 'object') {
        const obj = v as Record<string, unknown>;
        const entry: Partial<DevAudienceAvailability> = {};
        if (obj.dev !== undefined) entry.dev = Boolean(obj.dev);
        if (obj.players !== undefined) entry.players = Boolean(obj.players);
        if (entry.dev !== undefined || entry.players !== undefined) {
          sanitizedUpdates[key] = entry;
        }
      }
    }
    const sanitizedPricing = sanitizePricingMap(body.pricing);
    const rawStockLimits =
      body.stockLimits && typeof body.stockLimits === 'object' && !Array.isArray(body.stockLimits)
        ? (body.stockLimits as Record<string, unknown>)
        : undefined;
    const rawResetClaims = Array.isArray(body.resetStockClaims)
      ? body.resetStockClaims.filter((v): v is string => typeof v === 'string')
      : undefined;
    const prevStudioState = devStudioStore.getStudioState();
    const result = await devStudioStore.applyAvailabilityUpdates(
      sanitizedUpdates,
      false,
      Object.keys(sanitizedPricing).length > 0 ? sanitizedPricing : undefined,
      rawStockLimits,
      rawResetClaims
    );
    const studioState = await syncAccountsToStudioState();
    const devPublicState = devStudioStore.getPublicState(true);
    const affectsPlayers = doesAvailabilityUpdateAffectPlayers({
      prevAvailability: prevStudioState.availability,
      nextAvailability: studioState.availability,
      prevPricing: prevStudioState.pricing,
      nextPricing: studioState.pricing,
      prevStockLimits: prevStudioState.stockLimits,
      nextStockLimits: studioState.stockLimits,
      resetStockClaims: rawResetClaims,
    });
    if (affectsPlayers) {
      kickAllActiveMatchesForUpdate();
      broadcastAllClients({
        type: 'dev:game_updated',
        minLoadingMs: DEV_UPDATE_LOADING_MIN_MS,
        changedCount: result.changedCount,
        devOnly: false,
        requireSyncAfterUpdate: true,
        publicState: result.publicState,
      });
      broadcastPresence();
    } else {
      broadcastDevClients({
        type: 'dev:game_updated',
        minLoadingMs: DEV_UPDATE_LOADING_MIN_MS,
        changedCount: result.changedCount,
        devOnly: true,
        requireSyncAfterUpdate: false,
        publicState: devPublicState,
      });
    }
    res.json({
      ok: true,
      changedCount: result.changedCount,
      devOnly: !affectsPlayers,
      requireSyncAfterUpdate: affectsPlayers,
      minLoadingMs: DEV_UPDATE_LOADING_MIN_MS,
      studioState,
      publicState: devPublicState,
    });
  });

  const buildAdminPlayersList = (): AdminPlayerSummary[] => {
    const onlineCounts = getOnlineSessionCountsByAccountId();
    return accountStore.listAllAccounts().map((acc) => {
      const sessions = onlineCounts.get(acc.id) ?? 0;
      return {
        account: acc,
        online: sessions > 0,
        activeSessions: sessions,
      };
    });
  };

  app.get('/api/dev/players', async (req, res) => {
    const devAccount = requireDevWithPasscode(req, res);
    if (!devAccount) return;
    await syncAccountsToStudioState({ persistSql: false });
    const devPublic = devStudioStore.getPublicState(true);
    res.json({
      ok: true,
      players: buildAdminPlayersList(),
      catalogItems: devPublic.catalogItems,
    });
  });

  app.post('/api/dev/players/:id/grant', async (req, res) => {
    const devAccount = requireDevWithPasscode(req, res);
    if (!devAccount) return;
    const targetKey = decodeURIComponent(String(req.params.id || '')).trim();
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const grantItemIds = Array.isArray(body.grantItemIds)
      ? body.grantItemIds.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
      : typeof body.grantItemId === 'string' && body.grantItemId.trim()
      ? [body.grantItemId.trim()]
      : undefined;
    const removeItemIds = Array.isArray(body.removeItemIds)
      ? body.removeItemIds.filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
      : undefined;
    const result = await accountStore.adminGrantToAccount(targetKey, {
      cashDelta: typeof body.cashDelta === 'number' ? body.cashDelta : undefined,
      spDelta: typeof body.spDelta === 'number' ? body.spDelta : undefined,
      rpDelta: typeof body.rpDelta === 'number' ? body.rpDelta : undefined,
      grantItemIds,
      removeItemIds,
      resetProgression: Boolean(body.resetProgression),
    });
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    pushAccountUpdateToSessions(result.account);
    res.json({
      ok: true,
      account: result.account,
      players: buildAdminPlayersList(),
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.post('/api/dev/players/:id/ban', async (req, res) => {
    const devAccount = requireDevWithPasscode(req, res);
    if (!devAccount) return;
    const targetKey = decodeURIComponent(String(req.params.id || '')).trim();
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const banned = body.banned !== false;
    const reason = typeof body.reason === 'string' ? body.reason : undefined;
    const result = await accountStore.setAccountBan(targetKey, banned, reason);
    if (!result.ok) {
      res.status(result.status).json({ error: result.error });
      return;
    }
    let kickedCount = 0;
    if (banned) {
      kickedCount = kickAccountSessions(
        result.account.id,
        result.account.bannedReason || 'Account banned by Developer Admin.',
        true
      );
    }
    const studioState = await syncAccountsToStudioState();
    res.json({
      ok: true,
      account: result.account,
      kickedCount,
      players: buildAdminPlayersList(),
      studioState,
    });
  });

  app.post('/api/dev/players/:id/kick', async (req, res) => {
    const devAccount = requireDevWithPasscode(req, res);
    if (!devAccount) return;
    const targetKey = decodeURIComponent(String(req.params.id || '')).trim();
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const target = accountStore
      .listAllAccounts()
      .find((a) => a.id === targetKey || a.username.toLowerCase() === targetKey.toLowerCase());
    if (!target) {
      res.status(404).json({ error: `Player "${targetKey}" not found.` });
      return;
    }
    const reason =
      typeof body.reason === 'string' && body.reason.trim()
        ? body.reason.trim().slice(0, 160)
        : 'Kicked from server by Developer Admin.';
    const kickedCount = kickAccountSessions(target.id, reason, false);
    res.json({
      ok: true,
      kickedCount,
      username: target.username,
      players: buildAdminPlayersList(),
    });
  });

  app.put('/api/dev/pricing', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawPricing =
      body.pricing && typeof body.pricing === 'object' && !Array.isArray(body.pricing)
        ? body.pricing
        : body.updates && typeof body.updates === 'object' && !Array.isArray(body.updates)
          ? body.updates
          : null;
    const sanitizedPricing = rawPricing ? sanitizePricingMap(rawPricing) : {};
    const rawStockLimits =
      body.stockLimits && typeof body.stockLimits === 'object' && !Array.isArray(body.stockLimits)
        ? (body.stockLimits as Record<string, unknown>)
        : undefined;
    const rawResetClaims = Array.isArray(body.resetStockClaims)
      ? body.resetStockClaims.filter((v): v is string => typeof v === 'string')
      : undefined;
    if (
      Object.keys(sanitizedPricing).length === 0 &&
      (!rawStockLimits || Object.keys(rawStockLimits).length === 0) &&
      (!rawResetClaims || rawResetClaims.length === 0)
    ) {
      res.status(400).json({ error: 'No valid pricing or stock limit updates provided.' });
      return;
    }
    const prevStudioState = devStudioStore.getStudioState();
    const result = await devStudioStore.applyAvailabilityUpdates(
      {},
      false,
      Object.keys(sanitizedPricing).length > 0 ? sanitizedPricing : undefined,
      rawStockLimits,
      rawResetClaims
    );
    const studioState = await syncAccountsToStudioState();
    const devPublicState = devStudioStore.getPublicState(true);
    const affectsPlayers = doesAvailabilityUpdateAffectPlayers({
      prevAvailability: prevStudioState.availability,
      nextAvailability: studioState.availability,
      prevPricing: prevStudioState.pricing,
      nextPricing: studioState.pricing,
      prevStockLimits: prevStudioState.stockLimits,
      nextStockLimits: studioState.stockLimits,
      resetStockClaims: rawResetClaims,
    });
    if (affectsPlayers) {
      broadcastAllClients({
        type: 'dev:public_state',
        publicState: result.publicState,
      });
    } else {
      broadcastDevClients({
        type: 'dev:public_state',
        publicState: devPublicState,
      });
    }
    res.json({
      ok: true,
      changedCount: result.changedCount,
      devOnly: !affectsPlayers,
      studioState,
      publicState: devPublicState,
    });
  });

  app.put('/api/dev/sprint', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const chassis: BikeCategory = body.chassis === 'mtb' ? 'mtb' : 'fixie';
    const rawFrameKey =
      typeof body.frameKey === 'string' && body.frameKey.trim()
        ? body.frameKey.trim().slice(0, 200)
        : null;
    const resetToDefault = Boolean(body.resetToDefault);

    let saved: Awaited<ReturnType<typeof devStudioStore.saveSprintConfig>> = null;
    if (resetToDefault && rawFrameKey && rawFrameKey !== '__default__') {
      saved = await devStudioStore.deleteSprintConfigForFrame(rawFrameKey, chassis);
    } else {
      const rawSprint =
        body.sprintConfig && typeof body.sprintConfig === 'object' && !Array.isArray(body.sprintConfig)
          ? body.sprintConfig
          : body;
      saved = await devStudioStore.saveSprintConfig(rawSprint, chassis, rawFrameKey);
    }
    if (!saved) {
      res.status(400).json({ error: 'Invalid sprint rig configuration payload.' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    const playerPublic = devStudioStore.getPublicState(false);
    const devPublicState = devStudioStore.getPublicState(true);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: playerPublic,
    });
    res.json({
      ok: true,
      chassis: saved.chassis,
      frameKey: rawFrameKey ?? '__default__',
      sprintConfig: saved.sprintConfig,
      mtbSprintConfig: saved.mtbSprintConfig,
      sprintConfigs: saved.sprintConfigs,
      studioState,
      publicState: devPublicState,
    });
  });

  app.put('/api/dev/character', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawFrameKey =
      typeof body.frameKey === 'string' && body.frameKey.trim()
        ? body.frameKey.trim().slice(0, 200)
        : null;
    const resetToDefault = Boolean(body.resetToDefault);

    let saved:
      | {
          state: unknown;
          characterConfig: unknown;
          characterConfigs: unknown;
        }
      | null = null;

    if (resetToDefault && rawFrameKey && rawFrameKey !== '__default__') {
      saved = await devStudioStore.deleteCharacterConfigForFrame(rawFrameKey);
    } else {
      const rawChar =
        body.characterConfig &&
        typeof body.characterConfig === 'object' &&
        !Array.isArray(body.characterConfig)
          ? body.characterConfig
          : body;
      saved = await devStudioStore.saveCharacterConfig(rawChar, rawFrameKey);
    }
    if (!saved) {
      res.status(400).json({ error: 'Invalid character rig configuration payload.' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    const playerPublic = devStudioStore.getPublicState(false);
    const devPublicState = devStudioStore.getPublicState(true);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: playerPublic,
    });
    res.json({
      ok: true,
      frameKey: rawFrameKey && rawFrameKey !== '__default__' ? rawFrameKey : '__default__',
      characterConfig: saved.characterConfig,
      characterConfigs: saved.characterConfigs,
      studioState,
      publicState: devPublicState,
    });
  });

  app.put('/api/dev/camera', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawCam =
      body.cameraConfig &&
      typeof body.cameraConfig === 'object' &&
      !Array.isArray(body.cameraConfig)
        ? body.cameraConfig
        : body;
    const saved = await devStudioStore.saveCameraConfig(rawCam);
    if (!saved) {
      res.status(400).json({ error: 'Invalid camera rig configuration payload.' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    const playerPublic = devStudioStore.getPublicState(false);
    const devPublicState = devStudioStore.getPublicState(true);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: playerPublic,
    });
    res.json({
      ok: true,
      cameraConfig: saved.cameraConfig,
      studioState,
      publicState: devPublicState,
    });
  });

  app.put('/api/dev/bike-tune', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawTune =
      body.tune && typeof body.tune === 'object' && !Array.isArray(body.tune)
        ? body.tune
        : body;
    const saved = await devStudioStore.saveBikeTune(rawTune);
    if (!saved) {
      res.status(400).json({ error: 'Invalid bike tune payload.' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    const playerPublic = devStudioStore.getPublicState(false);
    const devPublicState = devStudioStore.getPublicState(true);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: playerPublic,
    });
    res.json({
      ok: true,
      tune: saved.tune,
      studioState,
      publicState: devPublicState,
    });
  });

  app.put('/api/dev/map-studio', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body =
      req.body && typeof req.body === 'object'
        ? (req.body as Record<string, unknown>)
        : {};
    const saved = await devStudioStore.saveMapStudioData({
      mapId: typeof body.mapId === 'string' ? (body.mapId as MapId) : undefined,
      scene: body.scene as any,
      mapStudioMeshes: Array.isArray(body.mapStudioMeshes)
        ? (body.mapStudioMeshes as any)
        : undefined,
      mapStudioTextures: Array.isArray(body.mapStudioTextures)
        ? (body.mapStudioTextures as any)
        : undefined,
    });
    const studioState = await syncAccountsToStudioState();
    const devPublicState = devStudioStore.getPublicState(true);
    broadcastAllClients({
      type: 'dev:public_update',
      publicState: saved.publicState,
    });
    res.json({
      ok: true,
      studioState,
      publicState: devPublicState,
    });
  });

  app.put('/api/dev/characters', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawChar =
      body.character && typeof body.character === 'object' && !Array.isArray(body.character)
        ? body.character
        : body;
    const saved = await devStudioStore.saveAutoRigCharacter(rawChar);
    if (!saved) {
      res.status(400).json({ error: 'Invalid auto-rig character payload.' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    const devPublicState = devStudioStore.getPublicState(true);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: saved.publicState,
    });
    res.json({
      ok: true,
      character: saved.character,
      studioState,
      publicState: devPublicState,
    });
  });

  app.delete('/api/dev/characters/:id', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const charId = decodeURIComponent(String(req.params.id || '')).trim();
    if (!charId) {
      res.status(400).json({ error: 'Missing character ID.' });
      return;
    }
    const saved = await devStudioStore.deleteAutoRigCharacter(charId);
    const studioState = await syncAccountsToStudioState();
    const devPublicState = devStudioStore.getPublicState(true);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: saved.publicState,
    });
    res.json({
      ok: true,
      studioState,
      publicState: devPublicState,
    });
  });

  app.put('/api/dev/typography', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawTypo =
      body.typography && typeof body.typography === 'object' && !Array.isArray(body.typography)
        ? body.typography
        : body;
    const saved = await devStudioStore.saveTypography(rawTypo);
    const studioState = await syncAccountsToStudioState();
    const devPublicState = devStudioStore.getPublicState(true);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: saved.publicState,
    });
    res.json({
      ok: true,
      typography: saved.typography,
      studioState,
      publicState: devPublicState,
    });
  });

  app.put('/api/dev/earnings', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawEarnings =
      body.mapEarnings && typeof body.mapEarnings === 'object' && !Array.isArray(body.mapEarnings)
        ? body.mapEarnings
        : body;
    const saved = await devStudioStore.saveMapEarnings(rawEarnings);
    const studioState = await syncAccountsToStudioState();
    const devPublicState = devStudioStore.getPublicState(true);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: saved.publicState,
    });
    res.json({
      ok: true,
      mapEarnings: saved.mapEarnings,
      studioState,
      publicState: devPublicState,
    });
  });

  app.put('/api/dev/tutorial', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawTutorial =
      body.tutorial && typeof body.tutorial === 'object' && !Array.isArray(body.tutorial)
        ? body.tutorial
        : body;
    const saved = await devStudioStore.saveTutorial(rawTutorial);
    const studioState = await syncAccountsToStudioState();
    const devPublicState = devStudioStore.getPublicState(true);
    broadcastAllClients({
      type: 'dev:public_state',
      publicState: saved.publicState,
    });
    res.json({
      ok: true,
      tutorial: saved.tutorial,
      studioState,
      publicState: devPublicState,
    });
  });

  // -------------------------------------------------------------------------
  // Cloud SQL API (Firebase Auth ID token verification + short TTL caching)
  // -------------------------------------------------------------------------
  const PUBLIC_CONFIG_TTL_MS = 15_000;
  const LEADERBOARD_TTL_MS = 10_000;
  const ITEM_CACHE_TTL_MS = 15_000;
  const HYDRATED_MESH_TTL_MS = 120_000;
  const HYDRATED_MESH_MAX_BYTES = 96 * 1024 * 1024;

  let publicStudioSqlCache: { expiresAt: number; payload: Record<string, unknown> | null; etag: string } | null = null;
  let leaderboardSqlCache: { expiresAt: number; entries: unknown[] } | null = null;
  const itemSqlCache = new Map<string, { expiresAt: number; payload: Record<string, unknown> | null }>();

  interface HydratedMeshCacheEntry {
    expiresAt: number;
    etag: string;
    byteSize: number;
    data: Record<string, unknown>;
    chunks: Record<string, string>;
  }
  const hydratedMeshLru = new Map<string, HydratedMeshCacheEntry>();
  let hydratedMeshLruBytes = 0;

  function setHydratedMeshLru(itemId: string, entry: HydratedMeshCacheEntry): void {
    const existing = hydratedMeshLru.get(itemId);
    if (existing) {
      hydratedMeshLruBytes = Math.max(0, hydratedMeshLruBytes - existing.byteSize);
      hydratedMeshLru.delete(itemId);
    }
    if (entry.byteSize > HYDRATED_MESH_MAX_BYTES / 2) return;
    while (hydratedMeshLruBytes + entry.byteSize > HYDRATED_MESH_MAX_BYTES && hydratedMeshLru.size > 0) {
      const oldestKey = hydratedMeshLru.keys().next().value;
      if (!oldestKey) break;
      const oldest = hydratedMeshLru.get(oldestKey);
      hydratedMeshLru.delete(oldestKey);
      if (oldest) hydratedMeshLruBytes = Math.max(0, hydratedMeshLruBytes - oldest.byteSize);
    }
    hydratedMeshLru.set(itemId, entry);
    hydratedMeshLruBytes += entry.byteSize;
  }

  function invalidatePublicStudioSqlCache(itemId?: string): void {
    publicStudioSqlCache = null;
    if (itemId) {
      itemSqlCache.delete(itemId);
      const cached = hydratedMeshLru.get(itemId);
      if (cached) {
        hydratedMeshLruBytes = Math.max(0, hydratedMeshLruBytes - cached.byteSize);
        hydratedMeshLru.delete(itemId);
      }
    } else {
      itemSqlCache.clear();
      hydratedMeshLru.clear();
      hydratedMeshLruBytes = 0;
    }
  }
  onSqlCacheInvalidate = invalidatePublicStudioSqlCache;

  function ensureSqlReady(res: express.Response): boolean {
    if (!isSqlConfigured()) {
      res.status(503).json({ error: 'Cloud database is not configured yet.' });
      return false;
    }
    return true;
  }

  async function requireSqlAdmin(req: AuthRequest, res: express.Response): Promise<boolean> {
    if (!req.user?.uid) {
      res.status(401).json({ error: 'Authentication required.' });
      return false;
    }
    if (isVerifiedAdminToken(req.user)) {
      return true;
    }
    if (!isSqlConfigured()) {
      res.status(403).json({ error: 'Cloud admin permissions required.' });
      return false;
    }
    try {
      const role = await getUserRoleByUid(req.user.uid);
      if (role === 'admin') return true;
    } catch {
      // deny on lookup failure
    }
    res.status(403).json({ error: 'Cloud admin permissions required.' });
    return false;
  }

  function formatPublicConfigRow(row: NonNullable<Awaited<ReturnType<typeof getDevStudioPublicConfigSql>>>) {
    return {
      ...row.publicConfig,
      ownerUid: row.ownerUid,
      version: row.version,
      clientUpdatedAt: row.clientUpdatedAt,
      catalogItemIds: row.catalogItemIds,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  function formatStudioItemRow(row: NonNullable<Awaited<ReturnType<typeof getDevStudioItemSql>>>) {
    return {
      itemId: row.itemId,
      ownerUid: row.ownerUid,
      kind: row.kind,
      itemKey: row.itemKey,
      data: row.data,
      chunkRefs: row.chunkRefs,
      deleted: row.deleted,
      clientUpdatedAt: row.clientUpdatedAt,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  }

  app.get('/api/cloud/admin/status', requireAuth, async (req: AuthRequest, res) => {
    const user = req.user!;
    const isBootstrapAdmin = isVerifiedAdminToken(user);
    let isAdmin = isBootstrapAdmin;
    if (isSqlConfigured()) {
      try {
        const existingRole = await getUserRoleByUid(user.uid);
        if (existingRole === 'admin') isAdmin = true;
        if (user.email) {
          await upsertUserRecord({
            uid: user.uid,
            email: user.email,
            role: isAdmin ? 'admin' : 'player',
          });
        }
      } catch (err) {
        console.error('[CloudSQL] admin status check failed:', err);
      }
    }
    res.json({ ok: true, isAdmin });
  });

  app.get('/api/cloud/player-save', requireAuth, async (req: AuthRequest, res) => {
    if (!ensureSqlReady(res)) return;
    try {
      const row = await getPlayerSaveByUid(req.user!.uid);
      if (!row) {
        res.json({ exists: false, data: null });
        return;
      }
      res.json({
        exists: true,
        data: {
          ...row.payload,
          ownerUid: row.uid,
          clientUpdatedAt: row.clientUpdatedAt,
          createdAt: row.createdAt.toISOString(),
          updatedAt: row.updatedAt.toISOString(),
        },
      });
    } catch {
      res.status(500).json({ error: 'Failed to load player save.' });
    }
  });

  app.put('/api/cloud/player-save', requireAuth, async (req: AuthRequest, res) => {
    if (!ensureSqlReady(res)) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
    if (!body) {
      res.status(400).json({ error: 'Invalid player save payload.' });
      return;
    }
    const clientUpdatedAt =
      typeof body.clientUpdatedAt === 'string' && body.clientUpdatedAt
        ? body.clientUpdatedAt.slice(0, 64)
        : new Date().toISOString();
    const {
      ownerUid: _ownerUid,
      createdAt: _createdAt,
      updatedAt: _updatedAt,
      ...rawPayload
    } = body;
    try {
      // Merge with existing payload so partial field updates preserve untouched fields
      const existing = await getPlayerSaveByUid(req.user!.uid);
      const mergedPayload = existing
        ? { ...existing.payload, ...rawPayload, clientUpdatedAt }
        : { ...rawPayload, clientUpdatedAt };
      const saved = await upsertPlayerSaveByUid({
        uid: req.user!.uid,
        payload: mergedPayload,
        clientUpdatedAt,
      });
      res.json({
        ok: true,
        clientUpdatedAt: saved?.clientUpdatedAt ?? clientUpdatedAt,
        updatedAt: saved?.updatedAt.toISOString() ?? new Date().toISOString(),
      });
    } catch {
      res.status(500).json({ error: 'Failed to save player progress.' });
    }
  });

  app.get('/api/cloud/leaderboard', async (req, res) => {
    if (!ensureSqlReady(res)) return;
    const rawLimit = Number(req.query.limit ?? 50);
    const limitVal = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.round(rawLimit))) : 50;
    const now = Date.now();
    if (leaderboardSqlCache && leaderboardSqlCache.expiresAt > now) {
      res.json({ entries: leaderboardSqlCache.entries.slice(0, limitVal) });
      return;
    }
    try {
      const rows = await listPublicLeaderboardSql(200);
      const formatted = rows.map((r) => ({
        ...r,
        ownerUid: r.uid,
        updatedAt: r.updatedAt.toISOString(),
      }));
      leaderboardSqlCache = { expiresAt: now + LEADERBOARD_TTL_MS, entries: formatted };
      res.json({ entries: formatted.slice(0, limitVal) });
    } catch {
      res.status(500).json({ error: 'Failed to load leaderboard.' });
    }
  });

  app.put('/api/cloud/leaderboard', requireAuth, async (req: AuthRequest, res) => {
    if (!ensureSqlReady(res)) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    try {
      await upsertLeaderboardEntrySql({
        uid: req.user!.uid,
        username: typeof body.username === 'string' ? body.username : 'rider',
        betaSlot: Number(body.betaSlot) || 0,
        rankName: typeof body.rankName === 'string' ? body.rankName : 'Rookie',
        rankPoints: Number(body.rankPoints) || 0,
        dsRaces: Number(body.dsRaces) || 0,
        dsWins: Number(body.dsWins) || 0,
        dsLosses: Number(body.dsLosses) || 0,
        dsBestTimeSec: Number(body.dsBestTimeSec) || 0,
        isPublic: body.isPublic !== false,
      });
      leaderboardSqlCache = null;
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to update leaderboard.' });
    }
  });

  app.get('/api/cloud/dev-studio/public', async (req, res) => {
    if (!ensureSqlReady(res)) return;
    await ensureHydratedFromCloudSql();
    const now = Date.now();
    if (publicStudioSqlCache && publicStudioSqlCache.expiresAt > now) {
      res.setHeader('ETag', publicStudioSqlCache.etag);
      res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=30');
      if (req.headers['if-none-match'] === publicStudioSqlCache.etag) {
        res.status(304).end();
        return;
      }
      res.json({
        exists: publicStudioSqlCache.payload !== null,
        data: publicStudioSqlCache.payload,
      });
      return;
    }
    try {
      const row = await getDevStudioPublicConfigSql();
      const payload = row ? formatPublicConfigRow(row) : null;
      const etag = row
        ? `"pub-${row.version}-${row.clientUpdatedAt}-${row.catalogItemIds.length}"`
        : '"pub-empty"';
      publicStudioSqlCache = { expiresAt: now + PUBLIC_CONFIG_TTL_MS, payload, etag };
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'public, max-age=10, stale-while-revalidate=30');
      if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }
      res.json({ exists: payload !== null, data: payload });
    } catch {
      res.status(500).json({ error: 'Failed to load cloud studio config.' });
    }
  });

  app.put('/api/cloud/dev-studio/public', requireAuth, async (req: AuthRequest, res) => {
    if (!(await requireSqlAdmin(req, res))) return;
    if (!ensureSqlReady(res)) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
    if (!body) {
      res.status(400).json({ error: 'Invalid public config payload.' });
      return;
    }
    const clientUpdatedAt =
      typeof body.clientUpdatedAt === 'string' && body.clientUpdatedAt
        ? body.clientUpdatedAt.slice(0, 64)
        : new Date().toISOString();
    const version = Math.max(1, Math.min(1000, Math.round(Number(body.version) || 1)));
    const catalogItemIds = Array.isArray(body.catalogItemIds)
      ? body.catalogItemIds.filter((x): x is string => typeof x === 'string').slice(0, 250)
      : [];
    try {
      const existing = await getDevStudioPublicConfigSql();
      const {
        ownerUid: _ownerUid,
        createdAt: _createdAt,
        updatedAt: _updatedAt,
        ...cleanIncoming
      } = body;
      const mergedConfig = existing
        ? { ...existing.publicConfig, ...cleanIncoming }
        : cleanIncoming;
      const saved = await upsertDevStudioPublicConfigSql({
        ownerUid: req.user!.uid,
        version,
        clientUpdatedAt,
        publicConfig: mergedConfig,
        catalogItemIds,
      });
      publicStudioSqlCache = null;
      res.json({
        ok: true,
        data: saved ? formatPublicConfigRow(saved) : null,
      });
    } catch {
      res.status(500).json({ error: 'Failed to save cloud studio config.' });
    }
  });

  app.get('/api/cloud/dev-studio/items/:itemId/hydrated', async (req, res) => {
    if (!ensureSqlReady(res)) return;
    const itemId = String(req.params.itemId || '').slice(0, 128);
    if (!itemId) {
      res.status(400).json({ error: 'Missing itemId.' });
      return;
    }
    const now = Date.now();
    const cached = hydratedMeshLru.get(itemId);
    if (cached && cached.expiresAt > now) {
      // Refresh LRU recency
      hydratedMeshLru.delete(itemId);
      hydratedMeshLru.set(itemId, cached);
      res.setHeader('ETag', cached.etag);
      res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
      if (req.headers['if-none-match'] === cached.etag) {
        res.status(304).end();
        return;
      }
      res.json({ exists: true, data: cached.data, chunks: cached.chunks });
      return;
    }
    try {
      const row = await getDevStudioItemSql(itemId);
      if (!row) {
        res.json({ exists: false, data: null, chunks: {} });
        return;
      }
      const formatted = formatStudioItemRow(row);
      const chunkRows =
        row.chunkRefs.length > 0 ? await getDevStudioChunksByParentSql(itemId) : [];
      const chunks: Record<string, string> = {};
      let byteSize = JSON.stringify(formatted).length;
      for (const ch of chunkRows) {
        chunks[ch.chunkId] = ch.data;
        byteSize += ch.data.length;
      }
      const etag = `"item-${itemId}-${row.clientUpdatedAt}-${row.chunkRefs.length}"`;
      setHydratedMeshLru(itemId, {
        expiresAt: now + HYDRATED_MESH_TTL_MS,
        etag,
        byteSize,
        data: formatted,
        chunks,
      });
      res.setHeader('ETag', etag);
      res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=120');
      if (req.headers['if-none-match'] === etag) {
        res.status(304).end();
        return;
      }
      res.json({ exists: true, data: formatted, chunks });
    } catch {
      res.status(500).json({ error: 'Failed to load hydrated studio item.' });
    }
  });

  app.get('/api/cloud/dev-studio/items/:itemId', async (req, res) => {
    if (!ensureSqlReady(res)) return;
    const itemId = String(req.params.itemId || '').slice(0, 128);
    if (!itemId) {
      res.status(400).json({ error: 'Missing itemId.' });
      return;
    }
    const now = Date.now();
    const cached = itemSqlCache.get(itemId);
    if (cached && cached.expiresAt > now) {
      res.json({ exists: cached.payload !== null, data: cached.payload });
      return;
    }
    try {
      const row = await getDevStudioItemSql(itemId);
      const payload = row ? formatStudioItemRow(row) : null;
      itemSqlCache.set(itemId, { expiresAt: now + ITEM_CACHE_TTL_MS, payload });
      res.json({ exists: payload !== null, data: payload });
    } catch {
      res.status(500).json({ error: 'Failed to load studio item.' });
    }
  });

  app.put('/api/cloud/dev-studio/items/:itemId', requireAuth, async (req: AuthRequest, res) => {
    if (!(await requireSqlAdmin(req, res))) return;
    if (!ensureSqlReady(res)) return;
    const itemId = String(req.params.itemId || '').slice(0, 128);
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
    if (!itemId || !body) {
      res.status(400).json({ error: 'Invalid studio item payload.' });
      return;
    }
    const chunkRefs = Array.isArray(body.chunkRefs)
      ? body.chunkRefs.filter((x): x is string => typeof x === 'string').slice(0, 128)
      : [];
    const dataObj =
      body.data && typeof body.data === 'object' && !Array.isArray(body.data)
        ? (body.data as Record<string, unknown>)
        : {};
    const clientUpdatedAt =
      typeof body.clientUpdatedAt === 'string' && body.clientUpdatedAt
        ? body.clientUpdatedAt.slice(0, 64)
        : new Date().toISOString();
    try {
      const saved = await upsertDevStudioItemSql({
        itemId,
        ownerUid: req.user!.uid,
        kind: typeof body.kind === 'string' ? body.kind : 'customPart',
        itemKey: typeof body.itemKey === 'string' ? body.itemKey : itemId,
        data: dataObj,
        chunkRefs,
        deleted: body.deleted === true,
        clientUpdatedAt,
      });
      invalidatePublicStudioSqlCache(itemId);
      res.json({ ok: true, data: saved ? formatStudioItemRow(saved) : null });
    } catch {
      res.status(500).json({ error: 'Failed to save studio item.' });
    }
  });

  app.delete('/api/cloud/dev-studio/items/:itemId', requireAuth, async (req: AuthRequest, res) => {
    if (!(await requireSqlAdmin(req, res))) return;
    if (!ensureSqlReady(res)) return;
    const itemId = String(req.params.itemId || '').slice(0, 128);
    try {
      const deleted = await deleteDevStudioItemSql(itemId);
      invalidatePublicStudioSqlCache(itemId);
      res.json({ ok: true, deleted });
    } catch {
      res.status(500).json({ error: 'Failed to delete studio item.' });
    }
  });

  app.put('/api/cloud/dev-studio/chunks/batch', requireAuth, async (req: AuthRequest, res) => {
    if (!(await requireSqlAdmin(req, res))) return;
    if (!ensureSqlReady(res)) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
    const rawChunks = Array.isArray(body?.chunks) ? body.chunks : null;
    if (!rawChunks || rawChunks.length === 0) {
      res.status(400).json({ error: 'Invalid chunk batch payload.' });
      return;
    }
    const sanitized = rawChunks
      .slice(0, 24)
      .filter(
        (c): c is { chunkId: string; parentItemId?: string; index?: number; data: string } =>
          Boolean(c && typeof c === 'object' && typeof c.chunkId === 'string' && typeof c.data === 'string')
      )
      .map((c) => ({
        chunkId: c.chunkId.slice(0, 128),
        parentItemId: (typeof c.parentItemId === 'string' ? c.parentItemId : c.chunkId).slice(0, 128),
        ownerUid: req.user!.uid,
        chunkIndex: Math.max(0, Math.round(Number(c.index) || 0)),
        data: c.data,
      }));
    if (sanitized.length === 0) {
      res.status(400).json({ error: 'No valid chunks in batch.' });
      return;
    }
    try {
      const written = await upsertDevStudioChunksBatchSql(sanitized);
      const parents = new Set(sanitized.map((c) => c.parentItemId));
      for (const pid of parents) {
        invalidatePublicStudioSqlCache(pid);
      }
      res.json({ ok: true, written });
    } catch {
      res.status(500).json({ error: 'Failed to save chunk batch.' });
    }
  });

  app.get('/api/cloud/dev-studio/chunks/:chunkId', async (req, res) => {
    if (!ensureSqlReady(res)) return;
    const chunkId = String(req.params.chunkId || '').slice(0, 128);
    if (!chunkId) {
      res.status(400).json({ error: 'Missing chunkId.' });
      return;
    }
    try {
      const row = await getDevStudioChunkSql(chunkId);
      if (!row) {
        res.json({ exists: false, data: null });
        return;
      }
      res.json({
        exists: true,
        data: {
          chunkId: row.chunkId,
          parentItemId: row.parentItemId,
          ownerUid: row.ownerUid,
          index: row.chunkIndex,
          data: row.data,
          updatedAt: row.updatedAt.toISOString(),
        },
      });
    } catch {
      res.status(500).json({ error: 'Failed to load studio chunk.' });
    }
  });

  app.put('/api/cloud/dev-studio/chunks/:chunkId', requireAuth, async (req: AuthRequest, res) => {
    if (!(await requireSqlAdmin(req, res))) return;
    if (!ensureSqlReady(res)) return;
    const chunkId = String(req.params.chunkId || '').slice(0, 128);
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
    if (!chunkId || !body || typeof body.data !== 'string') {
      res.status(400).json({ error: 'Invalid chunk payload.' });
      return;
    }
    const parentItemId = typeof body.parentItemId === 'string' ? body.parentItemId : chunkId;
    try {
      await upsertDevStudioChunkSql({
        chunkId,
        parentItemId,
        ownerUid: req.user!.uid,
        chunkIndex: Number(body.index) || 0,
        data: body.data,
      });
      invalidatePublicStudioSqlCache(parentItemId);
      res.json({ ok: true, chunkId });
    } catch {
      res.status(500).json({ error: 'Failed to save studio chunk.' });
    }
  });

  app.delete('/api/cloud/dev-studio/chunks/:chunkId', requireAuth, async (req: AuthRequest, res) => {
    if (!(await requireSqlAdmin(req, res))) return;
    if (!ensureSqlReady(res)) return;
    const chunkId = String(req.params.chunkId || '').slice(0, 128);
    try {
      const deleted = await deleteDevStudioChunkSql(chunkId);
      invalidatePublicStudioSqlCache();
      res.json({ ok: true, deleted });
    } catch {
      res.status(500).json({ error: 'Failed to delete studio chunk.' });
    }
  });

  app.post('/api/cloud/dev-studio/wipe-meshes', requireAuth, async (req: AuthRequest, res) => {
    if (!(await requireSqlAdmin(req, res))) return;
    if (!ensureSqlReady(res)) return;
    try {
      const result = await wipeDevStudioMeshesSql();
      invalidatePublicStudioSqlCache();
      res.json({ ok: true, deletedItems: result.deletedItems });
    } catch {
      res.status(500).json({ error: 'Failed to wipe uploaded meshes.' });
    }
  });

  app.get('/api/cloud/dev-studio/backups/:backupId', requireAuth, async (req: AuthRequest, res) => {
    if (!(await requireSqlAdmin(req, res))) return;
    if (!ensureSqlReady(res)) return;
    const backupId = String(req.params.backupId || '').slice(0, 64);
    try {
      const row = await getDevStudioBackupSql(backupId);
      if (!row) {
        res.json({ exists: false, data: null });
        return;
      }
      res.json({
        exists: true,
        data: {
          backupId: row.backupId,
          ownerUid: row.ownerUid,
          accounts: row.accounts,
          clientUpdatedAt: row.clientUpdatedAt,
          updatedAt: row.updatedAt.toISOString(),
        },
      });
    } catch {
      res.status(500).json({ error: 'Failed to load studio backup.' });
    }
  });

  app.put('/api/cloud/dev-studio/backups/:backupId', requireAuth, async (req: AuthRequest, res) => {
    if (!(await requireSqlAdmin(req, res))) return;
    if (!ensureSqlReady(res)) return;
    const backupId = String(req.params.backupId || '').slice(0, 64);
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
    if (!backupId || !body || !Array.isArray(body.accounts)) {
      res.status(400).json({ error: 'Invalid backup payload.' });
      return;
    }
    const clientUpdatedAt =
      typeof body.clientUpdatedAt === 'string' && body.clientUpdatedAt
        ? body.clientUpdatedAt.slice(0, 64)
        : new Date().toISOString();
    try {
      await upsertDevStudioBackupSql({
        backupId,
        ownerUid: req.user!.uid,
        accounts: body.accounts as Record<string, unknown>[],
        clientUpdatedAt,
      });
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Failed to save studio backup.' });
    }
  });

  // -------------------------------------------------------------------------
  // Player Bugs & Suggestions API (Cloud SQL PostgreSQL + local mirror)
  // -------------------------------------------------------------------------
  app.post('/api/feedback', async (req, res) => {
    const ipKey = req.ip || req.socket.remoteAddress || 'unknown';
    const nowMs = Date.now();
    const recent = (feedbackRateMap.get(ipKey) ?? []).filter((ts) => nowMs - ts < 60_000);
    if (recent.length >= 6) {
      res.status(429).json({ error: 'Too many submissions. Please wait a minute and try again.' });
      return;
    }

    const token = extractBearerToken(req);
    const claims = token ? accountStore.verifySessionToken(token) : null;
    const acct = claims ? accountStore.getAccountById(claims.accountId) : null;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const requestedId =
      typeof body.id === 'string' && isValidFeedbackId(body.id) ? body.id : undefined;
    const ownerUid =
      typeof body.ownerUid === 'string' && isValidFeedbackId(body.ownerUid)
        ? body.ownerUid
        : undefined;
    const reporterName = acct ? `@${acct.username}` : body.reporterName;

    const result = await feedbackStore.createReport(
      {
        ...body,
        reporterName,
      },
      { id: requestedId, ownerUid }
    );
    if (!result.ok) {
      res.status(400).json({ error: result.error });
      return;
    }

    let persistedReport: FeedbackReport = result.report;
    if (isSqlConfigured()) {
      try {
        persistedReport = await createFeedbackReportSql(result.report);
      } catch (err) {
        console.error('[CloudSQL] feedback mirror failed:', err);
      }
    }

    recent.push(nowMs);
    feedbackRateMap.set(ipKey, recent);
    res.status(201).json({ ok: true, report: persistedReport });
  });

  app.get('/api/dev/feedback', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const localReports = feedbackStore.listReports();
    let sqlReports: FeedbackReport[] = [];
    if (isSqlConfigured()) {
      try {
        sqlReports = await listFeedbackReportsSql(150);
      } catch (err) {
        console.error('[CloudSQL] feedback list failed:', err);
      }
    }
    const reports = mergeFeedbackReports(localReports, sqlReports);
    res.json({
      ok: true,
      reports,
      stats: summarizeFeedbackReports(reports),
    });
  });

  app.patch('/api/dev/feedback/:id', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const id = String(req.params.id || '');
    if (!isValidFeedbackId(id)) {
      res.status(400).json({ error: 'Invalid report ID.' });
      return;
    }
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const patch: { status?: 'open' | 'in_progress' | 'resolved' | 'dismissed'; devNote?: string } = {};
    if (body.status !== undefined) {
      patch.status = normalizeFeedbackStatus(body.status);
    }
    if (body.devNote !== undefined) {
      patch.devNote = sanitizeFeedbackText(body.devNote, FEEDBACK_LIMITS.maxDevNoteLen);
    }
    const localUpdated = await feedbackStore.updateReport(id, patch);
    let sqlUpdated: FeedbackReport | null = null;
    if (isSqlConfigured()) {
      try {
        sqlUpdated = await updateFeedbackReportSql(id, patch);
      } catch (err) {
        console.error('[CloudSQL] feedback update failed:', err);
      }
    }
    const updated = sqlUpdated ?? localUpdated;
    if (!updated) {
      res.status(404).json({ error: 'Report not found.' });
      return;
    }
    res.json({ ok: true, report: updated });
  });

  app.delete('/api/dev/feedback/:id', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const id = String(req.params.id || '');
    if (!isValidFeedbackId(id)) {
      res.status(400).json({ error: 'Invalid report ID.' });
      return;
    }
    const localDeleted = await feedbackStore.deleteReport(id);
    let sqlDeleted = false;
    if (isSqlConfigured()) {
      try {
        sqlDeleted = await deleteFeedbackReportSql(id);
      } catch (err) {
        console.error('[CloudSQL] feedback delete failed:', err);
      }
    }
    if (!localDeleted && !sqlDeleted) {
      res.status(404).json({ error: 'Report not found.' });
      return;
    }
    res.json({ ok: true, id });
  });

  // -------------------------------------------------------------------------
  // Poly Haven API Proxy & Asset Importer for Map Studio
  // -------------------------------------------------------------------------
  const polyHavenCache = new Map<
    string,
    { expiresAt: number; payload: Record<string, Record<string, unknown>> }
  >();
  const POLYHAVEN_HEADERS = {
    'User-Agent': 'BrakelessMapStudio/1.0 (+https://polyhaven.com)',
    Accept: 'application/json',
  };

  async function fetchPolyHavenAssetsCatalog(assetType: 'textures' | 'models') {
    const now = Date.now();
    const cached = polyHavenCache.get(assetType);
    if (cached && cached.expiresAt > now) {
      return cached.payload;
    }
    const resp = await fetch(`https://api.polyhaven.com/assets?t=${assetType}`, {
      headers: POLYHAVEN_HEADERS,
      signal: AbortSignal.timeout(15000),
    });
    if (!resp.ok) {
      throw new Error(`Poly Haven catalog responded with HTTP ${resp.status}`);
    }
    const json = (await resp.json()) as Record<string, Record<string, unknown>>;
    polyHavenCache.set(assetType, {
      expiresAt: now + 10 * 60 * 1000,
      payload: json,
    });
    return json;
  }

  app.get('/api/polyhaven/assets', async (req, res) => {
    const assetType: 'textures' | 'models' =
      String(req.query.type || '').toLowerCase() === 'models' ? 'models' : 'textures';
    const q = String(req.query.q || '').trim().toLowerCase();
    const categoryFilter = String(req.query.category || '').trim().toLowerCase();
    const limit = Math.max(12, Math.min(120, Number(req.query.limit) || 48));
    try {
      const rawMap = await fetchPolyHavenAssetsCatalog(assetType);
      const categoryCounts = new Map<string, number>();
      const items: Array<{
        id: string;
        name: string;
        type: 'textures' | 'models';
        categories: string[];
        tags: string[];
        downloadCount: number;
        thumbnailUrl: string;
      }> = [];
      for (const [id, entry] of Object.entries(rawMap)) {
        if (!entry || typeof entry !== 'object') continue;
        const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : id;
        const categories = Array.isArray(entry.categories)
          ? entry.categories.map((c) => String(c).trim()).filter(Boolean)
          : [];
        const tags = Array.isArray(entry.tags)
          ? entry.tags.map((t) => String(t).trim()).filter(Boolean)
          : [];
        for (const cat of categories) {
          categoryCounts.set(cat, (categoryCounts.get(cat) ?? 0) + 1);
        }
        if (categoryFilter && categoryFilter !== 'all') {
          if (!categories.some((c) => c.toLowerCase() === categoryFilter)) continue;
        }
        if (q) {
          const hay = `${id} ${name} ${categories.join(' ')} ${tags.join(' ')}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        items.push({
          id,
          name,
          type: assetType,
          categories,
          tags: tags.slice(0, 6),
          downloadCount: Number(entry.download_count) || 0,
          thumbnailUrl: `https://cdn.polyhaven.com/asset_img/thumbs/${encodeURIComponent(id)}.png?height=256`,
        });
      }
      items.sort((a, b) => b.downloadCount - a.downloadCount || a.name.localeCompare(b.name));
      const categories = [...categoryCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 18)
        .map(([name, count]) => ({ name, count }));
      res.json({
        ok: true,
        type: assetType,
        totalCount: items.length,
        categories,
        items: items.slice(0, limit),
      });
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? `Poly Haven API error: ${err.message}`
            : 'Unable to reach Poly Haven API.',
      });
    }
  });

  app.get('/api/polyhaven/files/:id', async (req, res) => {
    const assetId = String(req.params.id || '')
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '');
    if (!assetId) {
      res.status(400).json({ error: 'Invalid Poly Haven asset ID.' });
      return;
    }
    try {
      const resp = await fetch(`https://api.polyhaven.com/files/${encodeURIComponent(assetId)}`, {
        headers: POLYHAVEN_HEADERS,
        signal: AbortSignal.timeout(15000),
      });
      if (!resp.ok) {
        res.status(resp.status).json({ error: `Poly Haven returned HTTP ${resp.status}` });
        return;
      }
      const files = await resp.json();
      res.json({ ok: true, id: assetId, files });
    } catch (err) {
      res.status(502).json({
        error: err instanceof Error ? err.message : 'Unable to fetch Poly Haven files.',
      });
    }
  });

  app.post('/api/polyhaven/import', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawId = typeof body.id === 'string' ? body.id.trim() : '';
    const safeId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) {
      res.status(400).json({ error: 'Missing valid Poly Haven asset id.' });
      return;
    }
    const importType: 'textures' | 'models' = body.type === 'models' ? 'models' : 'textures';
    const preferredRes = body.resolution === '2k' ? '2k' : '1k';
    const displayName =
      typeof body.name === 'string' && body.name.trim()
        ? body.name.trim().slice(0, 72)
        : safeId.replace(/_/g, ' ');

    try {
      const filesResp = await fetch(
        `https://api.polyhaven.com/files/${encodeURIComponent(safeId)}`,
        { headers: POLYHAVEN_HEADERS, signal: AbortSignal.timeout(20000) }
      );
      if (!filesResp.ok) {
        res.status(502).json({ error: `Poly Haven metadata failed (${filesResp.status}).` });
        return;
      }
      const filesJson = (await filesResp.json()) as Record<string, any>;
      const assetsDir = devStudioStore.getAssetsDir();
      if (!fs.existsSync(assetsDir)) {
        fs.mkdirSync(assetsDir, { recursive: true });
      }

      const downloadedFilenames: string[] = [];
      const downloadToLocalAsset = async (
        remoteUrl: string,
        localFilename: string
      ): Promise<string> => {
        const cleanFile = localFilename.replace(/[^a-zA-Z0-9._-]/g, '_');
        const targetPath = path.join(assetsDir, cleanFile);
        const dl = await fetch(remoteUrl, {
          headers: POLYHAVEN_HEADERS,
          signal: AbortSignal.timeout(30000),
        });
        if (!dl.ok) {
          throw new Error(`Failed downloading ${remoteUrl} (${dl.status})`);
        }
        const buf = Buffer.from(await dl.arrayBuffer());
        fs.writeFileSync(targetPath, buf);
        downloadedFilenames.push(cleanFile);
        return `/api/dev/assets/${encodeURIComponent(cleanFile)}`;
      };

      const thumbUrl = `https://cdn.polyhaven.com/asset_img/thumbs/${encodeURIComponent(safeId)}.png?height=256`;

      if (importType === 'textures') {
        const pickMapEntry = (keys: string[]) => {
          for (const k of keys) {
            const node = filesJson[k];
            if (!node || typeof node !== 'object') continue;
            const resNode = node[preferredRes] ?? node['1k'] ?? node['2k'];
            if (!resNode || typeof resNode !== 'object') continue;
            const fmtNode = resNode.jpg ?? resNode.png ?? resNode.webp;
            if (fmtNode && typeof fmtNode.url === 'string') {
              const ext = resNode.jpg ? 'jpg' : resNode.png ? 'png' : 'webp';
              return { url: fmtNode.url as string, ext };
            }
          }
          return null;
        };

        const diffuseEntry = pickMapEntry(['Diffuse', 'col', 'albedo', 'BaseColor', 'diffuse']);
        const normalEntry = pickMapEntry(['nor_gl', 'Normal', 'nor_dx']);
        const roughEntry = pickMapEntry(['Rough', 'rough', 'roughness']);
        const aoEntry = pickMapEntry(['AO', 'ao', 'ambient_occlusion']);
        const metalEntry = pickMapEntry(['Metal', 'metal', 'metallic', 'arm']);

        if (!diffuseEntry && !normalEntry && !roughEntry) {
          res.status(400).json({ error: 'No compatible JPG/PNG PBR texture maps found for asset.' });
          return;
        }

        const nowIso = new Date().toISOString();
        const createdTextures: Array<{
          id: string;
          name: string;
          category: 'polyhaven';
          sourceKind: 'polyhaven';
          mapType: 'albedo' | 'normal' | 'roughness' | 'metalness' | 'ao' | 'custom';
          payloadUrl: string;
          previewHex: string;
          polyhavenId: string;
          thumbnailUrl: string;
          createdAt: string;
        }> = [];
        const pbrMapIds: Record<string, string | undefined> = {};

        const saveTexSlot = async (
          slotName: string,
          mapType: 'albedo' | 'normal' | 'roughness' | 'metalness' | 'ao',
          entry: { url: string; ext: string } | null
        ) => {
          if (!entry) return;
          const localUrl = await downloadToLocalAsset(
            entry.url,
            `ph-${safeId}-${slotName}.${entry.ext}`
          );
          const texId = `ph-tex-${safeId}-${slotName}`;
          createdTextures.push({
            id: texId,
            name: `${displayName} (${slotName})`,
            category: 'polyhaven',
            sourceKind: 'polyhaven',
            mapType,
            payloadUrl: localUrl,
            previewHex: mapType === 'normal' ? '#8080ff' : '#94a3b8',
            polyhavenId: safeId,
            thumbnailUrl: thumbUrl,
            createdAt: nowIso,
          });
          if (mapType === 'albedo') pbrMapIds.mapId = texId;
          else if (mapType === 'normal') pbrMapIds.normalMapId = texId;
          else if (mapType === 'roughness') pbrMapIds.roughnessMapId = texId;
          else if (mapType === 'ao') pbrMapIds.aoMapId = texId;
          else if (mapType === 'metalness') pbrMapIds.metalnessMapId = texId;
        };

        await saveTexSlot('diffuse', 'albedo', diffuseEntry);
        await saveTexSlot('normal', 'normal', normalEntry);
        await saveTexSlot('rough', 'roughness', roughEntry);
        await saveTexSlot('ao', 'ao', aoEntry);
        if (metalEntry && !roughEntry) {
          await saveTexSlot('metal', 'metalness', metalEntry);
        }

        await persistDevStudioToCloudSql({
          includeAccounts: false,
          rawAssetFilenames: downloadedFilenames,
        });

        res.json({
          ok: true,
          importType: 'textures',
          textureAsset: createdTextures[0],
          createdTextures,
          pbrMapIds,
        });
        return;
      }

      // importType === 'models'
      const glbBranch = filesJson.glb?.[preferredRes] ?? filesJson.glb?.['1k'] ?? filesJson.glb?.['2k'];
      const gltfBranch =
        filesJson.gltf?.[preferredRes] ?? filesJson.gltf?.['1k'] ?? filesJson.gltf?.['2k'];

      if (glbBranch?.glb?.url || glbBranch?.url) {
        const glbUrl = String(glbBranch?.glb?.url ?? glbBranch?.url);
        const localUrl = await downloadToLocalAsset(glbUrl, `ph-${safeId}.glb`);
        await persistDevStudioToCloudSql({
          includeAccounts: false,
          rawAssetFilenames: downloadedFilenames,
        });
        res.json({
          ok: true,
          importType: 'models',
          meshAsset: {
            id: `ph-mesh-${safeId}`,
            name: displayName,
            category: 'polyhaven',
            sourceKind: 'polyhaven',
            format: 'glb',
            payloadUrl: localUrl,
            defaultScale: [1, 1, 1],
            polyhavenId: safeId,
            thumbnailUrl: thumbUrl,
            createdAt: new Date().toISOString(),
          },
        });
        return;
      }

      const gltfEntry = gltfBranch?.gltf;
      if (!gltfEntry || typeof gltfEntry.url !== 'string') {
        res.status(400).json({ error: 'No GLB/GLTF model file available for this Poly Haven asset.' });
        return;
      }

      const gltfResp = await fetch(gltfEntry.url, {
        headers: POLYHAVEN_HEADERS,
        signal: AbortSignal.timeout(25000),
      });
      if (!gltfResp.ok) {
        res.status(502).json({ error: `Failed fetching GLTF manifest (${gltfResp.status}).` });
        return;
      }
      const gltfJson = (await gltfResp.json()) as Record<string, any>;
      const uriRewrite = new Map<string, string>();
      const includeMap =
        gltfEntry.include && typeof gltfEntry.include === 'object'
          ? (gltfEntry.include as Record<string, { url?: string }>)
          : {};

      for (const [relUri, meta] of Object.entries(includeMap)) {
        if (!meta || typeof meta.url !== 'string') continue;
        const flatPart = relUri.replace(/[\\/]+/g, '__').replace(/[^a-zA-Z0-9._-]/g, '_');
        const flatFilename = `ph-${safeId}-${flatPart}`;
        await downloadToLocalAsset(meta.url, flatFilename);
        uriRewrite.set(relUri, flatFilename);
        uriRewrite.set(relUri.replace(/^\.\//, ''), flatFilename);
      }

      if (Array.isArray(gltfJson.buffers)) {
        for (const buf of gltfJson.buffers) {
          if (buf && typeof buf.uri === 'string') {
            const mapped =
              uriRewrite.get(buf.uri) ?? uriRewrite.get(buf.uri.replace(/^\.\//, ''));
            if (mapped) buf.uri = mapped;
          }
        }
      }
      if (Array.isArray(gltfJson.images)) {
        for (const img of gltfJson.images) {
          if (img && typeof img.uri === 'string') {
            const mapped =
              uriRewrite.get(img.uri) ?? uriRewrite.get(img.uri.replace(/^\.\//, ''));
            if (mapped) img.uri = mapped;
          }
        }
      }

      const localGltfName = `ph-${safeId}.gltf`;
      fs.writeFileSync(path.join(assetsDir, localGltfName), JSON.stringify(gltfJson));
      downloadedFilenames.push(localGltfName);
      await persistDevStudioToCloudSql({
        includeAccounts: false,
        rawAssetFilenames: downloadedFilenames,
      });
      res.json({
        ok: true,
        importType: 'models',
        meshAsset: {
          id: `ph-mesh-${safeId}`,
          name: displayName,
          category: 'polyhaven',
          sourceKind: 'polyhaven',
          format: 'gltf',
          payloadUrl: `/api/dev/assets/${encodeURIComponent(localGltfName)}`,
          defaultScale: [1, 1, 1],
          polyhavenId: safeId,
          thumbnailUrl: thumbUrl,
          createdAt: new Date().toISOString(),
        },
      });
    } catch (err) {
      res.status(502).json({
        error:
          err instanceof Error
            ? `Poly Haven import failed: ${err.message}`
            : 'Poly Haven import failed.',
      });
    }
  });

  app.post('/api/dev/publish', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const bumpType = body.bumpType === 'major' ? 'major' : 'minor';
    const notes = Array.isArray(body.notes) ? body.notes.map((n) => String(n)) : [];
    const result = await devStudioStore.publishVersion({
      bumpType,
      title: typeof body.title === 'string' ? body.title : undefined,
      notes,
      author: account.username,
    });
    const studioState = await syncAccountsToStudioState();
    broadcastAllClients({
      type: 'dev:version_published',
      release: result.release,
      publicState: result.publicState,
    });
    res.json({
      ok: true,
      release: result.release,
      studioState,
      publicState: devStudioStore.getPublicState(true),
    });
  });

  app.post(
    '/api/dev/assets/chunk',
    express.raw({ limit: '32mb', type: '*/*' }),
    async (req, res) => {
      const account = requireDevWithPasscode(req, res);
      if (!account) return;
      const rawId = String(req.query.assetId || req.headers['x-asset-id'] || '');
      const rawExt = String(req.query.ext || req.headers['x-asset-ext'] || 'glb').toLowerCase();
      const chunkIndex = Number(req.query.chunkIndex ?? req.headers['x-chunk-index'] ?? 0);
      const totalChunks = Number(req.query.totalChunks ?? req.headers['x-total-chunks'] ?? 1);

      const safeId = rawId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120);
      const allowedExts = new Set([
        'glb',
        'gltf',
        'obj',
        'brks',
        'json',
        'png',
        'jpg',
        'jpeg',
        'webp',
        'bin',
        'hdr',
        'exr',
      ]);
      const ext = allowedExts.has(rawExt) ? rawExt : 'glb';

      if (
        !safeId ||
        !Number.isInteger(chunkIndex) ||
        !Number.isInteger(totalChunks) ||
        chunkIndex < 0 ||
        totalChunks < 1 ||
        chunkIndex >= totalChunks
      ) {
        res.status(400).json({ error: 'Invalid chunk metadata.' });
        return;
      }

      const chunkBuf = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.from(typeof req.body === 'string' ? req.body : '');
      const assetsDir = devStudioStore.getAssetsDir();
      if (!fs.existsSync(assetsDir)) {
        fs.mkdirSync(assetsDir, { recursive: true });
      }

      const chunkPath = path.join(assetsDir, `.part-${safeId}-${chunkIndex}.tmp`);
      fs.writeFileSync(chunkPath, chunkBuf);

      if (chunkIndex < totalChunks - 1) {
        res.json({ ok: true, completed: false, chunkIndex, totalChunks });
        return;
      }

      const finalFilename = `${safeId}.${ext}`;
      const assemblingPath = path.join(assetsDir, `.assemble-${safeId}-${crypto.randomUUID()}.tmp`);
      const finalPath = path.join(assetsDir, finalFilename);

      const fd = fs.openSync(assemblingPath, 'w');
      try {
        for (let i = 0; i < totalChunks; i++) {
          const partPath = path.join(assetsDir, `.part-${safeId}-${i}.tmp`);
          if (!fs.existsSync(partPath)) {
            throw new Error(`Missing chunk ${i} of ${totalChunks}`);
          }
          const partData = fs.readFileSync(partPath);
          fs.writeSync(fd, partData);
        }
      } catch (err) {
        fs.closeSync(fd);
        try {
          if (fs.existsSync(assemblingPath)) fs.unlinkSync(assemblingPath);
        } catch {
          // ignore
        }
        res.status(400).json({
          error: err instanceof Error ? err.message : 'Failed assembling uploaded file chunks.',
        });
        return;
      }
      fs.closeSync(fd);
      fs.renameSync(assemblingPath, finalPath);

      for (let i = 0; i < totalChunks; i++) {
        const partPath = path.join(assetsDir, `.part-${safeId}-${i}.tmp`);
        try {
          if (fs.existsSync(partPath)) fs.unlinkSync(partPath);
        } catch {
          // ignore
        }
      }

      if (ext !== 'brks') {
        await persistDevStudioToCloudSql({
          includeAccounts: false,
          rawAssetFilenames: [finalFilename],
        });
      }

      res.json({
        ok: true,
        completed: true,
        filename: finalFilename,
        payloadUrl: `/api/dev/assets/${encodeURIComponent(finalFilename)}`,
      });
    }
  );

  app.get('/api/dev/assets/:filename', async (req, res) => {
    await ensureHydratedFromCloudSql();
    const filePath = resolveConfinedAssetPath(req.params.filename);
    if (!filePath) {
      res.status(400).json({ error: 'Invalid asset filename.' });
      return;
    }
    const safeFilename = path.basename(filePath);
    if (!fs.existsSync(filePath)) {
      await restoreRawAssetFromSqlIfMissing(safeFilename, filePath);
    }
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: 'Asset not found.' });
      return;
    }
    const lower = safeFilename.toLowerCase();
    if (lower.endsWith('.glb')) res.type('model/gltf-binary');
    else if (lower.endsWith('.gltf')) res.type('model/gltf+json');
    else if (lower.endsWith('.bin')) res.type('application/octet-stream');
    else if (lower.endsWith('.obj')) res.type('text/plain; charset=utf-8');
    else if (lower.endsWith('.hdr')) res.type('application/octet-stream');
    else if (lower.endsWith('.exr')) res.type('application/octet-stream');
    else if (lower.endsWith('.png')) res.type('image/png');
    else if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) res.type('image/jpeg');
    else if (lower.endsWith('.webp')) res.type('image/webp');
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.sendFile(filePath);
  });

  app.post('/api/dev/import', async (req, res) => {
    const account = requireDevWithPasscode(req, res);
    if (!account) return;
    let payloadObj: Record<string, unknown> | null = null;
    const contentType = req.headers['content-type'] || '';
    if (contentType.includes('multipart/form-data')) {
      payloadObj = await parseMultipartFile(req);
    } else if (
      req.body &&
      typeof req.body === 'object' &&
      typeof (req.body as Record<string, unknown>).assetFilename === 'string'
    ) {
      const assetPath = resolveConfinedAssetPath(
        (req.body as Record<string, unknown>).assetFilename
      );
      if (assetPath && fs.existsSync(assetPath)) {
        try {
          payloadObj = JSON.parse(fs.readFileSync(assetPath, 'utf8')) as Record<string, unknown>;
        } catch {
          payloadObj = null;
        } finally {
          try {
            fs.unlinkSync(assetPath);
          } catch {
            // ignore
          }
        }
      }
    } else {
      payloadObj = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : null;
    }
    if (!payloadObj) {
      res.status(400).json({ error: 'Invalid import payload or multipart parse failure.' });
      return;
    }
    const rawStudio = payloadObj.studioState ?? payloadObj;
    const rawAccounts =
      rawStudio && typeof rawStudio === 'object' && 'accounts' in (rawStudio as Record<string, unknown>)
        ? (rawStudio as Record<string, unknown>).accounts
        : payloadObj.accounts;

    const importedAccountsRes = await accountStore.importAccountBackups(rawAccounts);
    const result = await devStudioStore.importStudioState(rawStudio);
    if (!result) {
      res.status(400).json({ error: 'Invalid .brks / studio state import payload.' });
      return;
    }
    const studioState = await syncAccountsToStudioState();
    const refreshedAccount = accountStore.getAccountWithBackupById(account.id);
    kickAllActiveMatchesForUpdate();
    broadcastAllClients({
      type: 'dev:game_updated',
      minLoadingMs: DEV_UPDATE_LOADING_MIN_MS,
      changedCount: 1,
      accountsImported: importedAccountsRes.importedCount > 0,
      publicState: result.publicState,
    });
    broadcastPresence();
    res.json({
      ok: true,
      studioState,
      publicState: devStudioStore.getPublicState(true),
      importedAccountsCount: importedAccountsRes.importedCount,
      ...(refreshedAccount
        ? {
            account: refreshedAccount.account,
            accountBackup: refreshedAccount.accountBackup,
          }
        : {}),
    });
  });

  app.post('/api/dev/cloud-hydrate', async (req, res) => {
    await ensureHydratedFromCloudSql();
    const account = requireDevAccount(req, res);
    if (!account) return;
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const rawAccounts = Array.isArray(body.accounts) ? body.accounts : undefined;
    const accountsRes = rawAccounts
      ? await accountStore.importAccountBackups(rawAccounts, {
          onlyInsertMissingOrEmptyExisting: false,
        })
      : { importedCount: 0, createdCount: 0, updatedCount: 0, accounts: accountStore.exportAllAccountBackups() };

    const studioRes = body.studioState
      ? await devStudioStore.hydrateFromCloud(body.studioState, {
          forceReplace: Boolean(body.force),
        })
      : {
          hydrated: false,
          serverNewerThanCloud: hasNonDefaultDevStudioContent(devStudioStore.getStudioState()),
          state: devStudioStore.getStudioState(),
          publicState: devStudioStore.getPublicState(true),
        };

    const studioState = await syncAccountsToStudioState({
      persistSql: studioRes.hydrated || accountsRes.importedCount > 0,
    });
    const refreshedAccount = accountStore.getAccountWithBackupById(account.id);
    if (studioRes.hydrated) {
      broadcastAllClients({
        type: 'dev:public_state',
        publicState: devStudioStore.getPublicState(false),
      });
    }
    res.json({
      ok: true,
      hydrated: studioRes.hydrated,
      serverNewerThanCloud: studioRes.serverNewerThanCloud,
      importedAccountsCount: accountsRes.importedCount,
      studioState,
      publicState: devStudioStore.getPublicState(true),
      ...(refreshedAccount
        ? {
            account: refreshedAccount.account,
            accountBackup: refreshedAccount.accountBackup,
          }
        : {}),
    });
  });

  app.use((err: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (req.path.startsWith('/api/')) {
      const status =
        err && typeof err === 'object' && 'status' in err && typeof (err as { status?: number }).status === 'number'
          ? (err as { status: number }).status
          : 500;
      const message =
        err instanceof Error ? err.message : 'Unexpected server error.';
      res.status(status).json({ error: message });
      return;
    }
    next(err);
  });

  let viteServer: ViteDevServer | null = null;
  if (IS_PROD) {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (req, res, next) => {
        if (req.path.startsWith('/api/') || req.path === '/ws') {
          next();
          return;
        }
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  } else {
    const disableHmr = process.env.DISABLE_HMR === 'true';
    const vitePromise = import('vite').then(({ createServer: createViteServer }) =>
      createViteServer({
        plugins: disableHmr
          ? [
              {
                name: 'disable-vite-hmr-client-ws',
                enforce: 'post',
                transform(code, id) {
                  if (
                    id.includes('vite/dist/client/client.mjs') ||
                    id.includes('vite/dist/client/bundledDevClient.mjs')
                  ) {
                    return code.replace(
                      'transport.connect(createHMRHandler(handleMessage));',
                      '/* HMR disabled: skip Vite WebSocket connection */'
                    );
                  }
                  return null;
                },
              },
            ]
          : undefined,
        server: {
          middlewareMode: true,
          hmr: disableHmr ? false : undefined,
          ws: disableHmr ? false : undefined,
          watch: disableHmr ? null : undefined,
        },
        appType: 'spa',
      })
    );
    vitePromise.then(
      (v) => {
        viteServer = v;
      },
      (err) => {
        console.error('Failed to initialize Vite dev server:', err);
        process.exit(1);
      }
    );
    app.use((req, res, next) => {
      if (viteServer) {
        viteServer.middlewares(req, res, next);
        return;
      }
      vitePromise.then(
        (v) => v.middlewares(req, res, next),
        (err) => next(err)
      );
    });
  }

  const httpServer = http.createServer(app);
  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 16 * 1024,
  });

  httpServer.on('upgrade', (request, socket, head) => {
    try {
      const reqUrl = new URL(request.url || '/', `http://${request.headers.host || 'localhost'}`);
      if (reqUrl.pathname !== '/ws') {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        wss.emit('connection', ws, request);
      });
    } catch {
      socket.destroy();
    }
  });

  wss.on('connection', (ws) => {
    const clientId = crypto.randomUUID();
    const session: ClientSession = {
      id: clientId,
      ws,
      accountId: null,
      username: null,
      playerName: `Rider-${clientId.slice(0, 4).toUpperCase()}`,
      bikePreview: sanitizeProfile(null, `Rider-${clientId.slice(0, 4).toUpperCase()}`),
      matchId: null,
      queueTimer: null,
      lastHeartbeatMs: Date.now(),
      msgCountWindowStart: Date.now(),
      msgCountInWindow: 0,
    };
    clients.set(clientId, session);

    ws.on('pong', () => {
      session.lastHeartbeatMs = Date.now();
    });

    sendJson(ws, {
      type: 'welcome',
      clientId,
      ...getPresenceSnapshot(),
    });
    sendJson(ws, {
      type: 'dev:maintenance_state',
      state: maintenanceState,
    });
    broadcastPresence();

    ws.on('message', (rawData) => {
      const nowMs = Date.now();
      let msg: Record<string, unknown>;
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        const parsed = JSON.parse(text);
        if (!parsed || typeof parsed !== 'object') return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      session.lastHeartbeatMs = nowMs;
      const type = typeof msg.type === 'string' ? msg.type : '';

      if (type === 'ping') {
        sendJson(ws, { type: 'pong', serverNowMs: nowMs, ...getPresenceSnapshot() });
        return;
      }

      if (nowMs - session.msgCountWindowStart > 1000) {
        session.msgCountWindowStart = nowMs;
        session.msgCountInWindow = 0;
      }
      session.msgCountInWindow += 1;
      if (type !== 'auth:identify' && type !== 'mp:room:resume' && session.msgCountInWindow > 120) {
        return;
      }

      if (type === 'auth:identify') {
        const claims = accountStore.verifySessionToken(msg.authToken);
        const verifiedAccount = claims ? accountStore.getAccountById(claims.accountId) : null;
        if (!verifiedAccount) {
          session.accountId = null;
          session.username = null;
          return;
        }
        if (verifiedAccount.banned && !isDeveloperAccount(verifiedAccount)) {
          const reason = verifiedAccount.bannedReason || 'Account banned by administrator.';
          sendJson(ws, { type: 'account:banned', reason });
          clients.delete(clientId);
          try {
            ws.close(1008, reason.slice(0, 120));
          } catch {
            // ignore
          }
          broadcastPresence();
          return;
        }
        session.accountId = verifiedAccount.id;
        session.username = verifiedAccount.username;
        session.playerName = verifiedAccount.username;
        return;
      }

      if (type === 'ds:queue:join') {
        const profile = sanitizeProfile(msg.profile, session.playerName);
        const claims = accountStore.verifySessionToken(msg.authToken);
        const verifiedAccount = claims ? accountStore.getAccountById(claims.accountId) : null;
        if (verifiedAccount) {
          if (verifiedAccount.banned && !isDeveloperAccount(verifiedAccount)) {
            const reason = verifiedAccount.bannedReason || 'Account banned by administrator.';
            sendJson(ws, { type: 'account:banned', reason });
            clients.delete(clientId);
            try {
              ws.close(1008, reason.slice(0, 120));
            } catch {
              // ignore
            }
            broadcastPresence();
            return;
          }
          session.accountId = verifiedAccount.id;
          session.username = verifiedAccount.username;
          profile.name = verifiedAccount.username;
          profile.betaSlot = verifiedAccount.betaSlot;
          profile.dsWins = verifiedAccount.progression.dsWins;
          profile.dsLosses = verifiedAccount.progression.dsLosses;
          profile.rankName = getRankTier(verifiedAccount.progression.rankPoints).name;
        }
        session.playerName = profile.name;
        session.bikePreview = profile;
        removeFromQueue(clientId);
        cleanupMatchForClient(clientId, true);

        const immediateBot = Boolean(msg.immediateBot);
        if (immediateBot) {
          matchWithBot(clientId);
          return;
        }

        // Check for another waiting player in queue right now
        let opponentId: string | null = null;
        while (waitingQueue.length > 0) {
          const candidateId = waitingQueue.shift()!;
          if (candidateId !== clientId && clients.has(candidateId)) {
            opponentId = candidateId;
            break;
          }
        }

        if (opponentId) {
          pairPlayers(opponentId, clientId);
          return;
        }

        // Put this player in the queue and automatically fall back to a Bot if nobody else is waiting
        waitingQueue.push(clientId);
        sendJson(ws, {
          type: 'ds:queue:waiting',
          ...getPresenceSnapshot(),
        });
        broadcastPresence();

        session.queueTimer = setTimeout(() => {
          session.queueTimer = null;
          if (waitingQueue.includes(clientId)) {
            matchWithBot(clientId);
          }
        }, QUEUE_BOT_FALLBACK_MS);
        return;
      }

      if (type === 'ds:queue:force_bot') {
        if (waitingQueue.includes(clientId)) {
          matchWithBot(clientId);
        }
        return;
      }

      if (type === 'ds:queue:leave') {
        removeFromQueue(clientId);
        cleanupMatchForClient(clientId, true);
        broadcastPresence();
        return;
      }

      if (type === 'mp:rooms:list') {
        sendJson(ws, {
          type: 'mp:rooms:list',
          rooms: roomManager.listRooms(),
        });
        return;
      }

      if (type === 'mp:room:create' || type === 'mp:room:join' || type === 'mp:room:quick_join') {
        const claims = accountStore.verifySessionToken(msg.authToken);
        const verifiedAccount = claims
          ? accountStore.getAccountById(claims.accountId)
          : session.accountId
          ? accountStore.getAccountById(session.accountId)
          : null;
        if (verifiedAccount) {
          if (verifiedAccount.banned && !isDeveloperAccount(verifiedAccount)) {
            const reason = verifiedAccount.bannedReason || 'Account banned by administrator.';
            sendJson(ws, { type: 'account:banned', reason });
            leaveRoomAndNotify(clientId);
            clients.delete(clientId);
            try {
              ws.close(1008, reason.slice(0, 120));
            } catch {
              // ignore
            }
            broadcastPresence();
            return;
          }
          session.accountId = verifiedAccount.id;
          session.username = verifiedAccount.username;
          session.playerName = verifiedAccount.username;
        } else {
          session.playerName = sanitizeRoomText(msg.playerName, session.playerName, 24);
        }

        const betaSlot = verifiedAccount?.betaSlot;
        const rankName = verifiedAccount
          ? getRankTier(verifiedAccount.progression.rankPoints).name
          : undefined;
        const isDevUser = verifiedAccount ? isDeveloperAccount(verifiedAccount) : false;
        const mpEnabled = isCatalogItemAvailableForUser(
          devStudioStore.getStudioState().availability,
          'feature:multiplayer',
          isDevUser,
          true
        );
        if (!mpEnabled) {
          sendJson(ws, {
            type: 'mp:room:error',
            code: 'FEATURE_DISABLED',
            message: 'Multiplayer is currently disabled in Developer Studio.',
          });
          return;
        }

        removeFromQueue(clientId);
        cleanupMatchForClient(clientId, true);

        if (type === 'mp:room:create') {
          const result = roomManager.createRoom({
            hostClientId: clientId,
            hostName: session.playerName,
            name: msg.name,
            minPlayers: msg.minPlayers,
            maxPlayers: msg.maxPlayers,
            isPrivate: msg.isPrivate,
            password: msg.password,
            appearance: msg.appearance,
            betaSlot,
            rankName,
            nowMs,
          });
          if (!result.ok) {
            sendJson(ws, {
              type: 'mp:room:error',
              code: result.code,
              message: result.error,
            });
            return;
          }
          notifyRoomLeave(result.previousLeave, clientId);
          sendJson(ws, {
            type: 'mp:room:joined',
            selfClientId: clientId,
            resumeToken: result.resumeToken,
            resumed: false,
            detail: result.detail,
          });
          broadcastRoomsList();
          return;
        }

        const joinResult =
          type === 'mp:room:join'
            ? roomManager.joinRoom({
                roomId: typeof msg.roomId === 'string' ? msg.roomId : '',
                clientId,
                playerName: session.playerName,
                password: msg.password,
                appearance: msg.appearance,
                betaSlot,
                rankName,
                nowMs,
              })
            : roomManager.quickJoinRandomPublicRoom({
                clientId,
                playerName: session.playerName,
                appearance: msg.appearance,
                betaSlot,
                rankName,
                nowMs,
              });

        if (!joinResult.ok) {
          sendJson(ws, {
            type: 'mp:room:error',
            code: joinResult.code,
            message: joinResult.error,
          });
          return;
        }

        notifyRoomLeave(joinResult.previousLeave, clientId);
        sendJson(ws, {
          type: 'mp:room:joined',
          selfClientId: clientId,
          resumeToken: joinResult.resumeToken,
          resumed: false,
          detail: joinResult.detail,
        });
        const otherIds = joinResult.detail.players
          .map((p) => p.clientId)
          .filter((id) => id !== clientId);
        if (otherIds.length > 0) {
          sendToClientIds(otherIds, {
            type: 'mp:player:joined',
            roomId: joinResult.detail.summary.id,
            player: joinResult.joinedPlayer,
          });
          sendToClientIds(otherIds, {
            type: 'mp:chat:message',
            message: joinResult.systemMessage,
          });
          sendToClientIds(otherIds, {
            type: 'mp:room:summary',
            summary: joinResult.detail.summary,
          });
        }
        broadcastRoomsList();
        return;
      }

      if (type === 'mp:room:resume') {
        const claims = accountStore.verifySessionToken(msg.authToken);
        const verifiedAccount = claims
          ? accountStore.getAccountById(claims.accountId)
          : session.accountId
          ? accountStore.getAccountById(session.accountId)
          : null;
        if (verifiedAccount) {
          if (verifiedAccount.banned && !isDeveloperAccount(verifiedAccount)) {
            const reason = verifiedAccount.bannedReason || 'Account banned by administrator.';
            sendJson(ws, { type: 'account:banned', reason });
            leaveRoomAndNotify(clientId);
            clients.delete(clientId);
            try {
              ws.close(1008, reason.slice(0, 120));
            } catch {
              // ignore
            }
            broadcastPresence();
            return;
          }
          session.accountId = verifiedAccount.id;
          session.username = verifiedAccount.username;
          session.playerName = verifiedAccount.username;
        }

        const requestedRoomId = typeof msg.roomId === 'string' ? msg.roomId : '';
        const resumeResult = roomManager.resumeRoomSession({
          roomId: requestedRoomId,
          resumeToken: msg.resumeToken,
          newClientId: clientId,
          nowMs,
        });
        if (!resumeResult.ok) {
          sendJson(ws, { type: 'mp:room:left', roomId: requestedRoomId });
          return;
        }

        if (resumeResult.oldClientId !== clientId) {
          const oldSession = clients.get(resumeResult.oldClientId);
          if (oldSession && oldSession.ws !== ws) {
            clients.delete(resumeResult.oldClientId);
            try {
              oldSession.ws.close(1000, 'Session resumed on newer socket');
            } catch {
              // ignore
            }
          }
        }

        sendJson(ws, {
          type: 'mp:room:joined',
          selfClientId: clientId,
          resumeToken: resumeResult.resumeToken,
          resumed: true,
          detail: resumeResult.detail,
        });

        const otherIds = resumeResult.detail.players
          .map((p) => p.clientId)
          .filter((id) => id !== clientId);
        if (otherIds.length > 0 && resumeResult.oldClientId !== clientId) {
          sendToClientIds(otherIds, {
            type: 'mp:player:migrated',
            roomId: resumeResult.detail.summary.id,
            oldClientId: resumeResult.oldClientId,
            player: resumeResult.player,
          });
          sendToClientIds(otherIds, {
            type: 'mp:room:summary',
            summary: resumeResult.detail.summary,
          });
        }
        if (resumeResult.hostChanged) {
          broadcastRoomsList();
        }
        return;
      }

      if (type === 'mp:room:leave') {
        const prevRoomId = roomManager.getRoomIdForClient(clientId);
        leaveRoomAndNotify(clientId);
        if (prevRoomId) {
          sendJson(ws, { type: 'mp:room:left', roomId: prevRoomId });
        }
        return;
      }

      if (type === 'mp:state') {
        const res = roomManager.updatePlayerState(clientId, msg.state, nowMs, msg.appearance);
        if (res && res.recipientIds.length > 0) {
          sendToClientIds(res.recipientIds, {
            type: 'mp:player:state',
            roomId: res.roomId,
            player: res.player,
          });
        }
        return;
      }

      if (type === 'mp:chat') {
        const res = roomManager.addChatMessage(clientId, msg.text, nowMs);
        if (!res.ok) {
          sendJson(ws, {
            type: 'mp:room:error',
            code: res.code,
            message: res.error,
          });
          return;
        }
        sendToClientIds(res.memberIds, {
          type: 'mp:chat:message',
          message: res.message,
        });
        return;
      }

      // Active PvP Drag Sprint events
      if (!session.matchId) return;
      const match = matches.get(session.matchId);
      if (!match || match.finished) return;
      const otherId = match.p1Id === clientId ? match.p2Id : match.p1Id;
      const other = clients.get(otherId);
      if (!other) return;

      if (type === 'ds:state') {
        const distanceMeters = Math.max(0, Math.min(250, Number(msg.distanceMeters) || 0));
        const speedMps = Math.max(0, Math.min(45, Number(msg.speedMps) || 0));
        const crankAngle = Number.isFinite(Number(msg.crankAngle)) ? Number(msg.crankAngle) : 0;
        const sprintAmount = Math.max(0, Math.min(1, Number(msg.sprintAmount) || 0));
        sendJson(other.ws, {
          type: 'ds:opponent:state',
          matchId: match.id,
          distanceMeters,
          speedMps,
          crankAngle,
          sprintAmount,
        });
        return;
      }

      if (type === 'ds:false_start') {
        const nextCount = (match.falseStarts[clientId] ?? 0) + 1;
        match.falseStarts[clientId] = nextCount;
        if (nextCount >= 3) {
          match.finished = true;
          sendJson(ws, {
            type: 'ds:match:dq',
            matchId: match.id,
            offender: 'self',
            falseStarts: nextCount,
          });
          sendJson(other.ws, {
            type: 'ds:match:dq',
            matchId: match.id,
            offender: 'opponent',
            falseStarts: nextCount,
          });
        } else {
          const resetStartAtMs = Date.now() + DRAG_COUNTDOWN_MS;
          match.startAtMs = resetStartAtMs;
          sendJson(ws, {
            type: 'ds:match:restart',
            matchId: match.id,
            offender: 'self',
            falseStarts: nextCount,
            countdownMs: DRAG_COUNTDOWN_MS,
          });
          sendJson(other.ws, {
            type: 'ds:match:restart',
            matchId: match.id,
            offender: 'opponent',
            falseStarts: nextCount,
            countdownMs: DRAG_COUNTDOWN_MS,
          });
        }
        return;
      }

      if (type === 'ds:finish') {
        const timeSec = Math.max(0.5, Math.min(180, Number(msg.timeSec) || 0));
        sendJson(other.ws, {
          type: 'ds:opponent:finish',
          matchId: match.id,
          timeSec,
        });
      }
    });

    ws.on('close', () => {
      removeFromQueue(clientId);
      cleanupMatchForClient(clientId, true);
      roomManager.markClientDisconnected(clientId, Date.now());
      clients.delete(clientId);
      broadcastPresence();
    });

    ws.on('error', () => {
      removeFromQueue(clientId);
      cleanupMatchForClient(clientId, true);
      roomManager.markClientDisconnected(clientId, Date.now());
      clients.delete(clientId);
      broadcastPresence();
    });
  });

  // Periodic stale socket sweep + keepalive ping + grace-period disconnect pruning
  const sweepTimer = setInterval(() => {
    const nowMs = Date.now();
    const cutoff = nowMs - 45000;
    const pingCutoff = nowMs - 8000;
    let changed = false;
    for (const [id, c] of clients.entries()) {
      if (c.lastHeartbeatMs < cutoff || c.ws.readyState !== WebSocket.OPEN) {
        removeFromQueue(id);
        cleanupMatchForClient(id, true);
        roomManager.markClientDisconnected(id, nowMs);
        clients.delete(id);
        if (c.ws.readyState === WebSocket.OPEN) {
          try {
            c.ws.terminate();
          } catch {
            // ignore
          }
        }
        changed = true;
      } else if (c.lastHeartbeatMs < pingCutoff) {
        try {
          c.ws.ping();
        } catch {
          // ignore
        }
      }
    }
    const expired = roomManager.pruneExpiredDisconnected(nowMs);
    for (const item of expired) {
      notifyRoomLeave(item.outcome, item.clientId);
    }
    if (changed) broadcastPresence();
  }, 5000);
  sweepTimer.unref?.();

  let listenRetries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let shuttingDown = false;

  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(sweepTimer);
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    for (const client of wss.clients) {
      try {
        client.terminate();
      } catch {
        // ignore
      }
    }
    try {
      wss.close();
    } catch {
      // ignore
    }
    const done = () => process.exit(0);
    const forceTimer = setTimeout(done, 1500);
    forceTimer.unref?.();
    const closeVite = () => {
      if (viteServer) {
        viteServer.close().catch(() => {}).finally(done);
      } else {
        done();
      }
    };
    if (httpServer.listening) {
      httpServer.closeAllConnections?.();
      httpServer.close(closeVite);
    } else {
      closeVite();
    }
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);

  const startListening = () => {
    if (shuttingDown) return;
    httpServer.listen(PORT, '0.0.0.0');
  };
  httpServer.on('listening', () => {
    console.log(`BRAKELESS server listening on http://0.0.0.0:${PORT}`);
  });
  httpServer.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code === 'EADDRINUSE' && listenRetries < 10 && !shuttingDown) {
      listenRetries += 1;
      console.warn(`Port ${PORT} is busy, retrying (${listenRetries}/10)...`);
      retryTimer = setTimeout(startListening, 300);
      return;
    }
    console.error('Failed to bind BRAKELESS server:', err);
    process.exit(1);
  });
  await hydrateServerStateFromCloudSql();
  startListening();
}

startServer().catch((err) => {
  console.error('Failed to start BRAKELESS server:', err);
  process.exit(1);
});
