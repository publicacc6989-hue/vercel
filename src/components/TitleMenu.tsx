import React, { useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  Coins,
  Compass,
  FileText,
  Layers,
  LogOut,
  Maximize2,
  MessageSquarePlus,
  Minimize2,
  Play,
  Settings,
  SlidersHorizontal,
  Trophy,
  Users,
  Wrench,
} from 'lucide-react';
import {
  ALL_MTB_FRAMESETS,
  BikeConfig,
  FRAMESETS,
  GEAR_RATIOS,
  MAPS,
  MapId,
  MTB_FORKS,
  MTB_WHEEL_SIZES,
  MTB_WHEELSETS,
  WHEELSETS,
} from '../game/types';
import { BetaStatusSnapshot, PlayerAccountPublic } from '../game/accountTypes';
import {
  formatVersionBadge,
  isCatalogItemAvailableForUser,
  isDeveloperAccount,
} from '../game/devStudioMath';
import type { DevPublicState } from '../game/devStudioTypes';
import { PlayerProgression, getRankTier } from '../game/playerStats';
import { PWAInstallButton } from './PWAInstallButton';
import { getAllArtworks, type GameArtwork } from '../game/gameArtworks';
import { getTranslations, type GameLanguage } from '../game/i18n';

interface TitleMenuProps {
  bikeConfig: BikeConfig;
  mapId: MapId;
  bestScore: number;
  progression: PlayerProgression;
  activePlayers: number;
  account?: PlayerAccountPublic | null;
  betaStatus?: BetaStatusSnapshot;
  devPublicState?: DevPublicState | null;
  isFullscreen: boolean;
  wallpaperId?: string;
  language?: GameLanguage;
  onSelectMap: (id: MapId) => void;
  onPlay: () => void;
  onPlayMap?: (id: MapId) => void;
  onOpenMultiplayer?: () => void;
  onOpenCustomize: () => void;
  onOpenStats: () => void;
  onOpenSettings: () => void;
  onOpenFrameBuilder?: () => void;
  onOpenHandlebarBuilder?: () => void;
  onOpenDevStudio?: () => void;
  onOpenTutorial?: () => void;
  onOpenFeedback?: () => void;
  onOpenVersionNews?: () => void;
  onSignOut?: () => void;
  cloudUserEmail?: string | null;
  cloudSyncStatus?: 'idle' | 'syncing' | 'synced' | 'error' | 'quota';
  cloudSyncMessage?: string | null;
  onConnectGoogleCloud?: () => void;
  onToggleFullscreen: () => void;
  onQuitToPortrait: () => void;
}

const SLIDE_INTERVAL_MS = 6500;

export const TitleMenu: React.FC<TitleMenuProps> = ({
  bikeConfig,
  mapId,
  bestScore,
  progression,
  activePlayers,
  account = null,
  devPublicState = null,
  isFullscreen,
  wallpaperId,
  language = 'en',
  onSelectMap,
  onPlay,
  onPlayMap,
  onOpenMultiplayer,
  onOpenCustomize,
  onOpenStats,
  onOpenSettings,
  onOpenFrameBuilder,
  onOpenHandlebarBuilder,
  onOpenDevStudio,
  onOpenTutorial,
  onOpenFeedback,
  onOpenVersionNews,
  onSignOut,
  onToggleFullscreen,
  onQuitToPortrait,
}) => {
  const t = getTranslations(language);
  const [view, setView] = useState<'main' | 'maps'>('main');
  const [brokenArtworkIds, setBrokenArtworkIds] = useState<Set<string>>(() => new Set());

  const artworks: GameArtwork[] = useMemo(() => {
    const all = getAllArtworks(devPublicState?.customArtworks);
    if (!wallpaperId) return all;
    const preferredIdx = all.findIndex((a) => a.id === wallpaperId);
    if (preferredIdx <= 0) return all;
    return [all[preferredIdx], ...all.slice(0, preferredIdx), ...all.slice(preferredIdx + 1)];
  }, [devPublicState?.customArtworks, wallpaperId]);

  const playableArtworks = useMemo(
    () => artworks.filter((a) => !brokenArtworkIds.has(a.id)),
    [artworks, brokenArtworkIds]
  );

  const [slideIndex, setSlideIndex] = useState(0);

  useEffect(() => {
    if (playableArtworks.length <= 1) return;
    const timer = window.setInterval(() => {
      setSlideIndex((prev) => (prev + 1) % playableArtworks.length);
    }, SLIDE_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [playableArtworks.length]);

  const activeSlideIdx = playableArtworks.length > 0 ? slideIndex % playableArtworks.length : 0;

  const isDevUser = isDeveloperAccount(account);
  const avail = devPublicState?.availability;
  const activeDevBike = bikeConfig.devBikeId
    ? devPublicState?.customBikes.find((b) => b.id === bikeConfig.devBikeId) ?? null
    : devPublicState?.stockBikeOverrides?.[
        bikeConfig.category === 'mtb' ? bikeConfig.mtbFrameset : bikeConfig.frameset
      ] ?? null;
  const frameBuilderAvail = isCatalogItemAvailableForUser(
    avail,
    'feature:frame-builder',
    isDevUser,
    true
  );
  const handlebarMakerAvail = isCatalogItemAvailableForUser(
    avail,
    'feature:handlebar-maker',
    isDevUser,
    true
  );
  const activeMapAvail = isCatalogItemAvailableForUser(
    avail,
    `feature:map-${mapId}`,
    isDevUser,
    true
  );
  const currentVersionLabel = formatVersionBadge(
    devPublicState?.versionState?.currentVersion ?? '1.0.0'
  );

  const rank = getRankTier(progression.rankPoints);
  const visibleMaps = MAPS.filter((m) =>
    isCatalogItemAvailableForUser(avail, `feature:map-${m.id}`, isDevUser, true)
  );
  const activeMap = visibleMaps.find((m) => m.id === mapId) ?? visibleMaps[0] ?? null;

  const isMtb = bikeConfig.category === 'mtb';
  const frameName = activeDevBike
    ? activeDevBike.name
    : isMtb
    ? ALL_MTB_FRAMESETS.find((f) => f.id === bikeConfig.mtbFrameset)?.name ?? 'MTB Frame'
    : bikeConfig.frameset === 'custom'
    ? 'Custom Frame'
    : FRAMESETS.find((f) => f.id === bikeConfig.frameset)?.name ?? 'Track Frame';
  const mtbWheelSizeLabel =
    MTB_WHEEL_SIZES.find((s) => s.id === bikeConfig.mtbWheelSize)?.id ?? '29er';
  const customWsId = isMtb
    ? bikeConfig.mtbWheelset.startsWith('custom:')
      ? bikeConfig.mtbWheelset.slice(7)
      : null
    : bikeConfig.wheelset.startsWith('custom:')
    ? bikeConfig.wheelset.slice(7)
    : null;
  const customWsName = customWsId
    ? devPublicState?.customWheelsets?.find(
        (w) => w.id === customWsId && w.chassis === bikeConfig.category
      )?.name
    : undefined;
  const mtbWheelsetName =
    (isMtb ? customWsName : undefined) ??
    MTB_WHEELSETS.find((w) => w.id === bikeConfig.mtbWheelset)?.name ??
    'FFWD Carbon';
  const fixieWheelsetName =
    (!isMtb ? customWsName : undefined) ??
    WHEELSETS.find((w) => w.id === bikeConfig.wheelset)?.name ??
    'Track Wheels';
  const specDetail = isMtb
    ? `${MTB_FORKS.find((f) => f.id === bikeConfig.mtbFork)?.name ?? 'Rigid Fork'} · ${mtbWheelSizeLabel} ${mtbWheelsetName}`
    : fixieWheelsetName;
  const gearLabel = isMtb
    ? `${bikeConfig.mtbChainringTeeth}T × 11–32T`
    : GEAR_RATIOS.find((g) => g.id === bikeConfig.gearRatioId)?.label ?? '49 / 15';

  const handleLaunchMap = (targetMapId: MapId) => {
    if (onPlayMap) {
      onPlayMap(targetMapId);
      return;
    }
    onSelectMap(targetMapId);
    onPlay();
  };

  // Secondary row items right of Free Roam (adaptive so grid stays flush with no dead holes)
  const secondaryTiles: Array<{
    key: string;
    label: string;
    subtitle: string;
    icon: React.ReactNode;
    onClick: () => void;
    disabled?: boolean;
    testId?: string;
  }> = [];

  if (frameBuilderAvail && onOpenFrameBuilder) {
    secondaryTiles.push({
      key: 'frame-builder',
      label: t.menuFrameBuilder,
      subtitle: t.menuFrameBuilderSub,
      icon: <Layers className="w-5 h-5" strokeWidth={1.9} />,
      onClick: onOpenFrameBuilder,
    });
  }
  if (handlebarMakerAvail && onOpenHandlebarBuilder) {
    secondaryTiles.push({
      key: 'bar-maker',
      label: t.menuHandlebarMaker,
      subtitle: t.menuHandlebarMakerSub,
      icon: <SlidersHorizontal className="w-5 h-5" strokeWidth={1.9} />,
      onClick: onOpenHandlebarBuilder,
    });
  }
  if (onOpenTutorial) {
    secondaryTiles.push({
      key: 'tutorial',
      label: t.menuTutorial,
      subtitle: t.menuTutorialSub,
      icon: <Coins className="w-5 h-5" strokeWidth={1.9} />,
      onClick: onOpenTutorial,
      testId: 'menu-tutorial-btn',
    });
  }
  secondaryTiles.push({
    key: 'quick-ride',
    label: activeMap ? activeMap.name : t.menuQuickRide,
    subtitle: activeMapAvail ? t.menuQuickRideSub : t.menuMapUnavailable,
    icon: <Compass className="w-5 h-5" strokeWidth={1.9} />,
    onClick: () => {
      if (activeMap && activeMapAvail) {
        handleLaunchMap(activeMap.id);
      } else {
        setView('maps');
      }
    },
    disabled: !activeMap,
    testId: 'menu-quick-ride-btn',
  });

  const row2GridColsClass =
    secondaryTiles.length === 1
      ? 'grid-cols-1'
      : secondaryTiles.length === 2
      ? 'grid-cols-1 sm:grid-cols-2'
      : secondaryTiles.length === 3
      ? 'grid-cols-1 sm:grid-cols-3'
      : 'grid-cols-2 sm:grid-cols-4';

  const controlHint =
    mapId === 'drag-sprint'
      ? t.menuControlsDrag
      : mapId === 'philippines-race'
      ? t.menuControlsRace
      : isMtb
      ? t.menuControlsMtb
      : t.menuControlsFixie;

  return (
    <div
      className="fixed inset-0 z-10 flex flex-col justify-between overflow-hidden bg-[#060b10] text-slate-100"
      data-testid="title-menu-root"
    >
      {/* Full-Screen Crossfading Artwork Slideshow (replaces 3D workshop background on title screen) */}
      <div className="absolute inset-0 z-0 pointer-events-none overflow-hidden" aria-hidden="true">
        {/* Styled fallback gradient if images fail to load */}
        <div
          className="absolute inset-0"
          style={{
            background:
              'radial-gradient(circle at 22% 28%, rgba(16, 185, 129, 0.22), transparent 52%), radial-gradient(circle at 80% 70%, rgba(14, 116, 144, 0.22), transparent 55%), linear-gradient(150deg, #050a10 0%, #09131d 55%, #060b10 100%)',
          }}
        />
        {playableArtworks.map((art, idx) => {
          const isActive = idx === activeSlideIdx;
          return (
            <img
              key={art.id}
              src={art.path}
              alt=""
              referrerPolicy="no-referrer"
              onError={() => {
                setBrokenArtworkIds((prev) => {
                  const next = new Set(prev);
                  next.add(art.id);
                  return next;
                });
              }}
              className={`absolute inset-0 w-full h-full object-cover object-center transition-opacity duration-[1400ms] ease-in-out motion-reduce:transition-none ${
                isActive ? 'opacity-100 menu-artwork-zoom' : 'opacity-0 scale-100'
              }`}
            />
          );
        })}
        {/* Measured scrim for WCAG AA contrast across bright & dark artwork frames */}
        <div className="absolute inset-0 bg-gradient-to-b from-[#05090e]/75 via-[#05090e]/42 to-[#05090e]/88" />
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_50%_48%,rgba(5,9,14,0.12)_0%,rgba(5,9,14,0.72)_100%)]" />
      </div>

      {/* Main Content Area */}
      <div
        className={`relative z-10 flex-1 min-h-0 flex flex-col items-center ${
          view === 'main'
            ? 'justify-center pt-6 pb-4'
            : 'justify-start pt-0 pb-6'
        } px-4 sm:px-8 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] overflow-y-auto overscroll-contain`}
      >
        {view === 'main' ? (
          <div className="w-full max-w-[1020px] flex flex-col items-center gap-6 sm:gap-7 my-auto">
            {/* Centered Title Banner (distinct emerald/obsidian cycling theme) */}
            <div className="relative flex items-center justify-center px-7 sm:px-11 py-3.5 sm:py-4 bg-[#071117]/82 backdrop-blur-md border border-slate-200/15 shadow-2xl -skew-x-[12deg]">
              <div className="flex items-center gap-3 sm:gap-4 skew-x-[12deg]">
                <svg
                  viewBox="0 0 48 48"
                  className="w-8 h-8 sm:w-10 sm:h-10 shrink-0"
                  aria-hidden="true"
                >
                  <circle
                    cx="24"
                    cy="24"
                    r="21"
                    fill="#071117"
                    stroke="#10b981"
                    strokeWidth="2.5"
                  />
                  <circle
                    cx="24"
                    cy="24"
                    r="14"
                    fill="none"
                    stroke="#cbd5e1"
                    strokeWidth="2"
                    strokeDasharray="4 3"
                  />
                  <circle cx="24" cy="24" r="5" fill="#10b981" />
                  <path
                    d="M24 9 L24 19 M24 29 L24 39 M11 16.5 L19.5 21.5 M28.5 26.5 L37 31.5 M37 16.5 L28.5 21.5 M19.5 26.5 L11 31.5"
                    stroke="#f1f5f9"
                    strokeWidth="2.1"
                    strokeLinecap="round"
                  />
                </svg>
                <h1 className="font-display text-3xl sm:text-5xl font-bold tracking-[0.06em] text-slate-50 leading-none select-none">
                  BRAKELESS
                </h1>
              </div>
              {/* Subtle architectural side slashes in emerald */}
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -left-2.5 inset-y-0 w-1.5 bg-emerald-400"
              />
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -right-2.5 inset-y-0 w-1.5 bg-teal-400"
              />
            </div>

            {/* Primary 4-column × 2-row Grid (Reference Layout Structure) */}
            <div className="w-full grid grid-cols-1 md:grid-cols-4 md:grid-rows-[132px_118px] gap-3">
              {/* Left Tall Hero Tile: Free Roam -> opens Map Picker */}
              <button
                type="button"
                data-start="true"
                data-testid="menu-freeroam-btn"
                onClick={(e) => {
                  e.currentTarget.blur();
                  setView('maps');
                }}
                className="group md:row-span-2 min-h-[140px] md:min-h-0 flex flex-col items-center justify-center gap-2.5 p-6 bg-[#08151d]/84 hover:bg-[#0d242e]/92 backdrop-blur-md border border-emerald-400/45 hover:border-emerald-300 shadow-2xl rounded-lg transition-all duration-200 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
              >
                <span className="w-12 h-12 rounded-full bg-emerald-500/18 border border-emerald-400/45 flex items-center justify-center text-emerald-300 group-hover:scale-105 group-hover:bg-emerald-500 group-hover:text-slate-950 transition-all duration-200">
                  <Play className="w-6 h-6 translate-x-0.5" fill="currentColor" strokeWidth={1.8} />
                </span>
                <span className="font-display text-2xl font-bold tracking-wide text-slate-50 leading-none">
                  {t.menuFreeRoam}
                </span>
                <span className="text-xs font-medium text-slate-300/90 text-center leading-snug">
                  {t.menuFreeRoamSub}
                </span>
                <span className="text-[11px] font-medium text-emerald-300/90 mt-0.5">
                  {activeMap
                    ? `${visibleMaps.length} maps · ${activeMap.name}`
                    : t.menuNoMaps}
                </span>
              </button>

              {/* Row 1 Right (3 Core Mode Tabs): Multiplayer, Bike Garage, Rank & Stats */}
              <button
                type="button"
                data-testid="open-multiplayer-btn"
                disabled={!onOpenMultiplayer}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onOpenMultiplayer?.();
                }}
                className="group min-h-[104px] md:min-h-0 flex flex-col items-center justify-center gap-2 p-4 bg-[#071118]/80 hover:bg-[#0f1f2b]/90 disabled:opacity-50 backdrop-blur-md border border-slate-200/15 hover:border-emerald-400/65 shadow-xl rounded-lg transition-all duration-200 cursor-pointer disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
              >
                <Users
                  className="w-6 h-6 text-slate-200 group-hover:text-emerald-300 transition-colors"
                  strokeWidth={1.85}
                />
                <span className="font-display text-base font-semibold text-slate-50 leading-tight whitespace-nowrap">
                  {t.menuMultiplayer}
                </span>
                <span className="text-[11px] text-slate-400 text-center leading-tight">
                  {t.menuMultiplayerSub}
                </span>
              </button>

              <button
                type="button"
                data-testid="menu-garage-btn"
                onClick={(e) => {
                  e.currentTarget.blur();
                  onOpenCustomize();
                }}
                className="group min-h-[104px] md:min-h-0 flex flex-col items-center justify-center gap-2 p-4 bg-[#071118]/80 hover:bg-[#0f1f2b]/90 backdrop-blur-md border border-slate-200/15 hover:border-emerald-400/65 shadow-xl rounded-lg transition-all duration-200 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
              >
                <Wrench
                  className="w-6 h-6 text-slate-200 group-hover:text-emerald-300 transition-colors"
                  strokeWidth={1.85}
                />
                <span className="font-display text-base font-semibold text-slate-50 leading-tight whitespace-nowrap">
                  {t.menuBikeGarage}
                </span>
                <span className="text-[11px] text-slate-400 text-center leading-tight">
                  {t.menuBikeGarageSub}
                </span>
              </button>

              <button
                type="button"
                data-testid="menu-stats-btn"
                onClick={(e) => {
                  e.currentTarget.blur();
                  onOpenStats();
                }}
                className="group min-h-[104px] md:min-h-0 flex flex-col items-center justify-center gap-2 p-4 bg-[#071118]/80 hover:bg-[#0f1f2b]/90 backdrop-blur-md border border-slate-200/15 hover:border-emerald-400/65 shadow-xl rounded-lg transition-all duration-200 cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
              >
                <Trophy
                  className={`w-6 h-6 transition-colors ${
                    progression.skillPoints > 0
                      ? 'text-emerald-300'
                      : 'text-slate-200 group-hover:text-emerald-300'
                  }`}
                  strokeWidth={1.85}
                />
                <span className="font-display text-base font-semibold text-slate-50 leading-tight whitespace-nowrap">
                  {t.menuRankStats}
                </span>
                <span className="text-[11px] text-slate-400 text-center leading-tight tabular-nums">
                  {progression.skillPoints > 0
                    ? `${progression.skillPoints} SP · ${rank.name}`
                    : t.menuRankStatsSub}
                </span>
              </button>

              {/* Row 2 Right (Adaptive 1..3 Tiles): Builders + Continue Active Map */}
              <div className={`md:col-span-3 grid ${row2GridColsClass} gap-3`}>
                {secondaryTiles.map((tile) => (
                  <button
                    key={tile.key}
                    type="button"
                    data-testid={tile.testId}
                    disabled={tile.disabled}
                    onClick={(e) => {
                      e.currentTarget.blur();
                      tile.onClick();
                    }}
                    className="group min-h-[92px] md:min-h-0 flex flex-col items-center justify-center gap-1.5 p-3.5 bg-[#071118]/76 hover:bg-[#0f1f2b]/88 disabled:opacity-45 backdrop-blur-md border border-slate-200/12 hover:border-teal-400/60 shadow-lg rounded-lg transition-all duration-200 cursor-pointer disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300"
                  >
                    <span className="text-slate-300 group-hover:text-teal-300 transition-colors">
                      {tile.icon}
                    </span>
                    <span className="font-display text-sm font-semibold text-slate-100 leading-tight text-center truncate max-w-full">
                      {tile.label}
                    </span>
                    <span className="text-[11px] text-slate-400 text-center leading-tight truncate max-w-full">
                      {tile.subtitle}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* Bottom Utility Row (Compact horizontal buttons echoing reference layout) */}
            <div className="w-full max-w-[820px] flex flex-wrap items-center justify-center gap-2.5">
              <button
                type="button"
                data-testid="menu-version-badge"
                onClick={(e) => {
                  e.currentTarget.blur();
                  onOpenVersionNews?.();
                }}
                className="flex-1 min-w-[128px] max-w-[168px] h-11 px-4 flex items-center justify-center gap-2 bg-[#071118]/80 hover:bg-[#0f1f2b]/92 backdrop-blur-md border border-slate-200/14 hover:border-slate-300/35 rounded-lg text-xs font-semibold text-slate-100 shadow-md transition-colors cursor-pointer whitespace-nowrap"
              >
                <FileText className="w-3.5 h-3.5 text-emerald-300 shrink-0" strokeWidth={2} />
                <span>{t.menuPatchNotes}</span>
              </button>

              {onOpenFeedback && (
                <button
                  type="button"
                  data-testid="menu-feedback-btn"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    onOpenFeedback();
                  }}
                  className="flex-1 min-w-[128px] max-w-[168px] h-11 px-4 flex items-center justify-center gap-2 bg-[#071118]/80 hover:bg-[#0f1f2b]/92 backdrop-blur-md border border-slate-200/14 hover:border-amber-400/55 rounded-lg text-xs font-semibold text-slate-100 shadow-md transition-colors cursor-pointer whitespace-nowrap"
                >
                  <MessageSquarePlus className="w-3.5 h-3.5 text-amber-300 shrink-0" strokeWidth={2} />
                  <span>Bugs &amp; Ideas</span>
                </button>
              )}

              <button
                type="button"
                data-testid="title-settings-btn"
                onClick={(e) => {
                  e.currentTarget.blur();
                  onOpenSettings();
                }}
                className="flex-1 min-w-[128px] max-w-[168px] h-11 px-4 flex items-center justify-center gap-2 bg-[#071118]/80 hover:bg-[#0f1f2b]/92 backdrop-blur-md border border-slate-200/14 hover:border-emerald-400/55 rounded-lg text-xs font-semibold text-slate-100 shadow-md transition-colors cursor-pointer whitespace-nowrap"
              >
                <Settings className="w-3.5 h-3.5 text-slate-300 shrink-0" strokeWidth={2} />
                <span>{t.menuSettings}</span>
              </button>

              <button
                type="button"
                aria-label={isFullscreen ? 'Exit fullscreen' : 'Enter fullscreen landscape'}
                onClick={(e) => {
                  e.currentTarget.blur();
                  onToggleFullscreen();
                }}
                className="flex-1 min-w-[128px] max-w-[168px] h-11 px-4 flex items-center justify-center gap-2 bg-[#071118]/80 hover:bg-[#0f1f2b]/92 backdrop-blur-md border border-slate-200/14 hover:border-slate-300/35 rounded-lg text-xs font-semibold text-slate-100 shadow-md transition-colors cursor-pointer whitespace-nowrap"
              >
                {isFullscreen ? (
                  <Minimize2 className="w-3.5 h-3.5 text-slate-300 shrink-0" strokeWidth={2} />
                ) : (
                  <Maximize2 className="w-3.5 h-3.5 text-slate-300 shrink-0" strokeWidth={2} />
                )}
                <span>{isFullscreen ? t.menuExitFullscreen : t.menuFullscreen}</span>
              </button>

              {isDevUser && onOpenDevStudio && (
                <button
                  type="button"
                  data-testid="open-dev-studio-btn"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    onOpenDevStudio();
                  }}
                  className="flex-1 min-w-[128px] max-w-[168px] h-11 px-4 flex items-center justify-center gap-1.5 bg-[#0a1d24]/88 hover:bg-emerald-500 hover:text-slate-950 backdrop-blur-md border border-emerald-400/55 rounded-lg text-xs font-bold text-emerald-300 shadow-md transition-colors cursor-pointer whitespace-nowrap"
                >
                  <span>{t.menuDevStudio}</span>
                </button>
              )}

              <PWAInstallButton variant="menu" />

              <button
                type="button"
                aria-label="Quit fullscreen to portrait"
                onClick={(e) => {
                  e.currentTarget.blur();
                  onQuitToPortrait();
                }}
                className="flex-1 min-w-[116px] max-w-[152px] h-11 px-4 flex items-center justify-center gap-2 bg-rose-950/82 hover:bg-rose-900/95 backdrop-blur-md border border-rose-400/35 hover:border-rose-300/65 rounded-lg text-xs font-semibold text-rose-100 shadow-md transition-colors cursor-pointer whitespace-nowrap"
              >
                <LogOut className="w-3.5 h-3.5 shrink-0" strokeWidth={2} />
                <span>{t.menuQuit}</span>
              </button>
            </div>

            {/* Subtle Current Bike Spec Line (unboxed metadata) */}
            <div className="flex flex-wrap items-center justify-center gap-x-2 gap-y-1 text-xs text-slate-300/90 max-w-2xl text-center">
              <span className="font-semibold text-emerald-300">
                {isMtb ? 'MTB CRIT' : 'FIXIE'}
              </span>
              <span aria-hidden="true" className="text-slate-500">·</span>
              <span>{frameName}</span>
              <span aria-hidden="true" className="text-slate-500">·</span>
              <span className="truncate max-w-[260px]">{specDetail}</span>
              <span aria-hidden="true" className="text-slate-500">·</span>
              <span className="font-mono tabular-nums text-slate-200">{gearLabel}</span>
              {bestScore > 0 && (
                <>
                  <span aria-hidden="true" className="text-slate-500">·</span>
                  <span className="font-mono tabular-nums text-slate-300">
                    Best {bestScore.toLocaleString()}
                  </span>
                </>
              )}
            </div>
          </div>
        ) : (
          /* MAP PICKER VIEW (opened by clicking Free Roam) */
          <div className="w-full max-w-[1080px] flex flex-col gap-4 pt-3 sm:pt-5 pb-4" data-testid="menu-map-picker">
            <div className="sticky top-0 z-20 flex flex-wrap items-center justify-between gap-3 bg-[#071118]/94 backdrop-blur-md border border-slate-200/18 rounded-xl px-4 sm:px-5 py-3 shadow-2xl shrink-0">
              <div className="flex items-center gap-3 min-w-0">
                <button
                  type="button"
                  data-testid="menu-map-picker-back"
                  onClick={() => setView('main')}
                  className="px-3 py-2 min-h-[40px] flex items-center gap-1.5 text-xs font-semibold text-slate-100 bg-slate-900/90 hover:bg-slate-800 border border-slate-700 rounded-lg cursor-pointer whitespace-nowrap shrink-0"
                >
                  <ArrowLeft className="w-4 h-4" strokeWidth={2} />
                  <span>{t.menuBackToMenu}</span>
                </button>
                <div className="min-w-0">
                  <h2 className="font-display text-xl sm:text-2xl font-bold text-slate-50 leading-tight">
                    {t.menuSelectMapTitle}
                  </h2>
                  <p className="text-xs text-slate-400 truncate">
                    {t.menuSelectMapDesc}
                  </p>
                </div>
              </div>
              <div className="text-xs text-slate-300 flex items-center gap-2 shrink-0">
                <span className="text-slate-400">{t.menuCurrentBuild}:</span>
                <span className="font-semibold text-emerald-300">{frameName}</span>
              </div>
            </div>

            {visibleMaps.length === 0 ? (
              <div className="bg-[#071118]/84 backdrop-blur-md border border-slate-200/15 rounded-xl p-10 text-center text-sm text-slate-300">
                {t.menuNoMaps}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
                {visibleMaps.map((m, idx) => {
                  const isActive = m.id === mapId;
                  const thumb =
                    playableArtworks.length > 0
                      ? playableArtworks[idx % playableArtworks.length]
                      : null;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      data-testid={`map-picker-card-${m.id}`}
                      onClick={(e) => {
                        e.currentTarget.blur();
                        handleLaunchMap(m.id);
                      }}
                      className={`group relative overflow-hidden text-left min-h-[168px] flex flex-col justify-between p-4 rounded-xl border transition-all duration-200 cursor-pointer shadow-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-emerald-300 ${
                        isActive
                          ? 'border-emerald-400 bg-[#091c22]/90'
                          : 'border-slate-200/15 bg-[#071118]/86 hover:border-emerald-400/65'
                      }`}
                    >
                      {thumb && (
                        <img
                          src={thumb.path}
                          alt=""
                          referrerPolicy="no-referrer"
                          className="absolute inset-0 w-full h-full object-cover object-center opacity-28 group-hover:opacity-42 group-hover:scale-105 transition-all duration-300 pointer-events-none"
                        />
                      )}
                      <div className="absolute inset-0 bg-gradient-to-t from-[#050b10]/95 via-[#050b10]/72 to-[#050b10]/55 pointer-events-none" />

                      <div className="relative z-10 space-y-1">
                        <div className="flex items-start justify-between gap-2">
                          <div className="font-display text-lg font-bold text-slate-50 leading-tight">
                            {m.name}
                          </div>
                          {isActive && (
                            <span className="text-[11px] font-semibold text-emerald-300 shrink-0 whitespace-nowrap">
                              {t.menuSelected}
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] font-medium text-teal-300/95 leading-snug">
                          {m.widthLabel}
                        </div>
                        <p className="text-xs text-slate-300/90 leading-relaxed pt-1 line-clamp-3">
                          {m.description}
                        </p>
                      </div>

                      <div className="relative z-10 pt-3 flex items-center justify-between text-xs font-semibold text-emerald-300 group-hover:text-emerald-200">
                        <span>{t.menuPlayMap}</span>
                        <Play className="w-3.5 h-3.5" fill="currentColor" strokeWidth={1.8} />
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Slim Bottom Info Bar (Reference Footer Geometry) */}
      <footer className="relative z-10 w-full border-t border-white/10 bg-[#050a0f]/86 backdrop-blur-md px-4 sm:px-6 py-2.5 pl-[max(1rem,env(safe-area-inset-left))] pr-[max(1rem,env(safe-area-inset-right))] flex flex-wrap items-center justify-between gap-x-4 gap-y-1.5 text-[11px] sm:text-xs text-slate-300 shrink-0">
        <p className="text-slate-300/90 truncate max-w-full sm:max-w-[54%]">
          {controlHint}
        </p>

        <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-slate-300">
          <span
            data-testid="active-players-count"
            className="font-mono tabular-nums font-semibold text-emerald-300 whitespace-nowrap"
          >
            {t.menuActivePlayers}: {activePlayers}
          </span>
          <span aria-hidden="true" className="text-slate-600">·</span>
          <span data-testid="title-rank-label" className="font-semibold text-slate-100 whitespace-nowrap">
            {rank.name}
          </span>
          <span aria-hidden="true" className="text-slate-600">·</span>
          <span
            data-testid="title-cash-balance"
            className="font-mono tabular-nums font-semibold text-teal-300 whitespace-nowrap"
          >
            ₱{progression.cash.toLocaleString()}
          </span>
          {account && (
            <>
              <span aria-hidden="true" className="text-slate-600">·</span>
              <span className="font-semibold text-slate-200 truncate max-w-[140px]">
                @{account.username}
              </span>
              {onSignOut && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.currentTarget.blur();
                    onSignOut();
                  }}
                  className="ml-1 text-[11px] font-semibold text-slate-300 hover:text-white underline underline-offset-2 cursor-pointer whitespace-nowrap"
                >
                  {t.menuSignOut}
                </button>
              )}
            </>
          )}
          <span aria-hidden="true" className="text-slate-600 hidden sm:inline">·</span>
          <span className="font-mono tabular-nums text-slate-400 hidden sm:inline whitespace-nowrap">
            {currentVersionLabel}
          </span>
        </div>
      </footer>
    </div>
  );
};
