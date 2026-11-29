import { lazy, Suspense, useState, type Dispatch, type MutableRefObject, type PointerEvent as ReactPointerEvent, type RefObject, type SetStateAction } from "react";
import { Button, SegmentedControl } from "../../shared/ui/ios/controls";
import { Loader } from "../../shared/ui/ios/effects";
import { fmtTime, supportsVideoDownloads } from "../../shared/api/api";
import type { Episode, Post, VideoCard } from "../../shared/api/types";
import { useStore, type PageInput, type Toast } from "../../shared/model/store";
import { Sheet } from "../../shared/ui/ui";
import { PlaybackProgress, PlaybackTime, PlayerControls, type PlaybackClock, type VideoHandle } from "../playback";
import type { DownloadContext } from "../playback/DownloadPanel";
import type { PlaybackQuality } from "../playback/VideoSurface";
import type { FeedMeta } from "./useFeedActions";
import type { FeedPanel } from "./useFeedViewport";
import { PlaybackSettingsPanel } from "./PlaybackSettingsPanel";
import { PanelSwipeArea } from "./PanelSwipeArea";
import { HOLD_SPEED_STEPS } from "./mobileHold";
import {
  IBack, IBoltF, IClose, ICompress, IList, IPauseF, IPlayF, ISearch,
} from "../../shared/ui/icons";
import { tr } from "../../shared/i18n";
import { hasPlaybackCapability } from "../../shared/lib/demoSource";

const DownloadPanel = lazy(() => import("../playback/DownloadPanel"));
const VideoDetailsPanel = lazy(() => import("./VideoDetailsPanel"));
const EpisodesPanel = lazy(() => import("./Panels").then(m => ({ default: m.EpisodesPanel })));
const CommentsPanel = lazy(() => import("./Panels").then(m => ({ default: m.CommentsPanel })));
const ArticlePanel = lazy(() => import("./Panels").then(m => ({ default: m.ArticlePanel })));

function PanelFallback() {
  return <div className="flex-1 grid place-items-center py-10"><Loader className="w-6 h-6 spinner" /></div>;
}

type Props = {
  videoRef: RefObject<VideoHandle | null>;
  barRef: MutableRefObject<HTMLDivElement | null>;
  playbackClock: PlaybackClock;
  isDesktop: boolean;
  active: boolean;
  fs: boolean;
  clean: boolean;
  idle: boolean;
  rotated: boolean;
  vpLandscape: boolean;
  theater: boolean;
  setTheater: Dispatch<SetStateAction<boolean>>;
  fullscreen: boolean;
  controlsLocked: boolean;
  paused: boolean;
  duration: number;
  rate: number;
  setRate: Dispatch<SetStateAction<number>>;
  effRate: number;
  holdRate?: number;
  muted: boolean;
  setMuted: Dispatch<SetStateAction<boolean>>;
  volume: number;
  setVolume: (v: number) => void;
  swipeEp: boolean;
  setSwipeEp: (v: boolean) => void;
  preferHevc: boolean;
  setPreferHevc: (v: boolean) => void;
  portraitFit: "contain" | "cover";
  setPortraitFit: Dispatch<SetStateAction<"contain" | "cover">>;
  quality: PlaybackQuality | null;
  codecQuality: "HD" | "SD" | null;
  hasHevc: boolean;
  playKey: string;
  curId: number;
  curEp: number;
  index: number;
  effectiveLength: number;
  kind: "video" | "post";
  meta: FeedMeta;
  likeCount: number;
  collectCount: number;
  episodes: Episode[];
  related: VideoCard[];
  follows: number[];
  followPending: boolean;
  post?: Post;
  articleHtml: string;
  panel: FeedPanel;
  setPanel: Dispatch<SetStateAction<FeedPanel>>;
  scrub: { pct: number; target: number } | null;
  barPct: number | null;
  onBarDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onBarMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onBarUp: (e: ReactPointerEvent<HTMLDivElement>, cancelled?: boolean) => void;
  pickEp: (ep: number) => void;
  go: (delta: number) => void;
  togglePip: () => Promise<void>;
  lockControls: () => void;
  toggleFull: () => void;
  exitFs: () => void;
  onFollow: () => Promise<void>;
  openTag: (tag: string) => void;
  openTagMenu: (selected?: string[]) => void;
  closePanels: () => void;
  pushPage: (page: PageInput) => void;
  toast: (msg: string, icon?: Toast["icon"], tag?: string) => void;
};

export function FeedPlayerShellChrome({
  videoRef, barRef, playbackClock,
  isDesktop, active, fs, idle, rotated, vpLandscape, theater, setTheater, fullscreen, controlsLocked,
  paused, duration, rate, setRate, effRate, holdRate = 0,
  muted, setMuted, volume, setVolume, swipeEp, setSwipeEp, preferHevc, setPreferHevc, portraitFit, setPortraitFit,
  quality, codecQuality, hasHevc, playKey, curId, curEp, index, effectiveLength, kind, meta, likeCount, collectCount, episodes, related,
  follows, followPending, post, articleHtml, panel, setPanel,
  scrub, barPct, onBarDown, onBarMove, onBarUp,
  pickEp, go, togglePip, lockControls, toggleFull, exitFs,
  onFollow, openTag, openTagMenu, closePanels, pushPage, toast,
}: Omit<Props, "clean">) {
  const { capabilities, activeSource, accountScope, lineEpoch } = useStore();
  const [download, setDownload] = useState<{ key: string; context: DownloadContext } | null>(null);
  const downloadKey = JSON.stringify([activeSource?.id, accountScope, lineEpoch, curId, curEp]);
  const playbackDisabled = kind === "video" && !hasPlaybackCapability(capabilities);
  const liveMeta = { ...meta, like: likeCount, collect: collectCount };
  const landscapeStage = rotated || vpLandscape;
  const edgePad = landscapeStage ? 24 : 16;
  const fsSafeLeft = rotated ? `calc(var(--sat, 0px) + ${edgePad}px)` : `calc(var(--sal, 0px) + ${edgePad}px)`;
  const fsSafeRight = rotated ? `calc(var(--sab, 0px) + ${edgePad}px)` : `calc(var(--sar, 0px) + ${edgePad}px)`;
  const fsBottomBase = rotated
    ? "12px"
    : vpLandscape
      ? "max(10px, var(--native-sab, env(safe-area-inset-bottom, 0px)))"
      : "calc(var(--sab, 0px) + 12px)";
  const fsTopBase = rotated
    ? "10px"
    : vpLandscape
      ? "max(8px, var(--native-sat, env(safe-area-inset-top, 0px)))"
      : "calc(var(--sat, 0px) + 6px)";
  const activePct = barPct ?? (scrub ? scrub.pct / 100 : null);
  const scrubbing = activePct !== null;
  const levelText = (level: PlaybackQuality["levels"][number]) => {
    if (level.width > 0 && level.height > 0) {
      return level.width < level.height ? `${level.width}×${level.height}` : `${level.height}p`;
    }
    return level.bitrate > 0 ? `${Math.round(level.bitrate / 1000)} kbps` : tr("原始画质");
  };
  const currentLevel = quality?.levels.find(level => level.index === quality.current)
    ?? (quality?.levels.length === 1 ? quality.levels[0] : undefined);
  const currentLabel = currentLevel ? levelText(currentLevel) : codecQuality;
  const canDownload = Boolean(isDesktop && supportsVideoDownloads() && activeSource?.id && kind === "video" && codecQuality);
  const openDownload = () => {
    if (!canDownload || !activeSource) return;
    const selectedLevel = quality?.levels.find(level => level.index === quality.selected) ?? currentLevel;
    setDownload({ key: downloadKey, context: {
      sourceId: activeSource.id, videoId: curId, ep: curEp, title: meta.title,
      source: codecQuality === "HD" ? "hevc" : "main", hasHevc,
      height: selectedLevel?.height,
      levels: quality?.levels.map(level => ({ height: level.height, label: levelText(level) })) ?? [],
    } });
  };
  const qualityPicker = quality && quality.levels.length > 1 ? (
    <select className="ios-input h-8 max-w-32 bg-s1 px-2 text-[12px] text-on" aria-label={tr("清晰度")}
      title={currentLabel ? tr("当前清晰度：{0}", currentLabel) : undefined}
      value={quality.levels.some(level => level.index === quality.selected) ? quality.selected : -1}
      onChange={event => videoRef.current?.setQuality(Number(event.target.value))}>
      <option value={-1}>{tr("自动")}</option>
      {quality.levels.map(level => <option key={level.index} value={level.index}>{levelText(level)}</option>)}
    </select>
  ) : currentLabel ? (
    <span className="px-2 text-[12px] text-white/80" aria-label={tr("当前清晰度：{0}", currentLabel)}>{currentLabel}</span>
  ) : null;
  const detailBody = (onClose?: () => void) => (
    <VideoDetailsPanel meta={liveMeta} videoId={curId} episodeCount={episodes.length}
      related={capabilities.detail.related ? related : []} following={follows.includes(meta.authorId)} followPending={followPending}
      onFollow={() => void onFollow()} onTag={openTag} onBlockTag={tag => openTagMenu([tag])} onClose={onClose}
      onAuthor={() => { if (capabilities.catalog.authors && meta.authorId > 0) { closePanels(); pushPage({ kind: "user", id: meta.authorId, name: meta.author }); } }}
      onRelated={(video, visible) => { closePanels(); pushPage({ kind: "feed", videoIds: visible.map(item => item.id), index: visible.findIndex(item => item.id === video.id), title: tr("相关推荐") }); }} />
  );

  return (
    <>
      {/* 桌面控制条 */}
      {isDesktop && !playbackDisabled && (
        <PlayerControls
          paused={paused} duration={duration} rate={rate} qualityControl={qualityPicker} onDownload={canDownload ? openDownload : undefined}
          clock={playbackClock}
          muted={muted} volume={volume} theater={theater} fullscreen={fullscreen}
          visible={active && !idle}
          seekEnabled={active && !controlsLocked}
          seekKey={playKey}
          dockInset={panel ? 372 : 0}
          nextDisabled={!(swipeEp && episodes.some((e) => e.ep_num === curEp + 1)) && index >= effectiveLength - 1}
          nextTitle={swipeEp && episodes.some((e) => e.ep_num === curEp + 1) ? tr("下一集 ↓") : tr("下一部 ↓")}
          swipeEp={swipeEp}
          onToggleSwipe={() => { const next = !swipeEp; setSwipeEp(next); toast(next ? tr("上下划切集已开启") : tr("上下划切集已关闭"), "info", "playback-hint"); }}
          onToggle={() => videoRef.current?.toggle()}
          onSeek={(t, source) => { videoRef.current?.seek(t, source); playbackClock.publish(t); }}
          onSeekInteraction={(phase, input, target, pointerTarget) => videoRef.current?.trace(`seek.input.${phase}`, { input, target, pointer_target: pointerTarget })}
          onRate={(r) => { setRate(r); videoRef.current?.rate(r); }}
          onMute={() => setMuted((m) => !m)}
          onVolume={(v) => setVolume(v)}
          onPip={togglePip}
          onLock={lockControls}
          onTheater={() => setTheater((v) => !v)}
          onFullscreen={toggleFull}
          onNext={() => {
            if (swipeEp) {
              const nx = episodes.find((e) => e.ep_num === curEp + 1);
              if (nx) {
                pickEp(nx.ep_num);
                toast(tr("第 {0}集{1}", nx.ep_num, episodes.length ? ` / ${episodes.length}` : ""), "info", "playback-hint");
                return;
              }
            }
            go(1);
          }}
        />
      )}

      {/* 移动端长按临时倍速指示条（0.5×~6× 连续加减速滑轨，无 1× 停顿，松手即恢复） */}
      {!isDesktop && active && holdRate > 0 && (() => {
        const holdMode = holdRate < 1 ? "slow" : "fast";
        return (
          <div
            role="status"
            aria-live="polite"
            data-hold-speed-pill
            data-hold-mode={holdMode}
            className="mobile-hold-speed-pill"
            style={{ top: rotated ? 18 : "calc(var(--sat, 0px) + 18px)" }}>
            <span className="mobile-hold-speed-value">{holdRate}×</span>
            <span className="mobile-hold-speed-chevrons" data-dir={holdMode} aria-hidden="true">
              <span /><span />
            </span>
            <span className="mobile-hold-speed-steps" aria-hidden="true">
              {HOLD_SPEED_STEPS.map((step, idx) => (
                <span
                  key={step}
                  data-zone-gap={idx === 2 || undefined}
                  data-active={step === holdRate || undefined}
                />
              ))}
            </span>
            <span className="mobile-hold-speed-hint">{tr("左右滑调速")}</span>
          </div>
        );
      })()}

      {/* 移动端全屏顶部/底部柔光渐变底衬（无 backdrop-filter，保证亮画面控件清晰且不闪烁） */}
      {!isDesktop && fs && !idle && (
        <>
          <div className="mobile-fs-top-scrim" aria-hidden="true" />
          <div className="mobile-fs-header"
            style={{
              top: fsTopBase,
              paddingLeft: fsSafeLeft,
              paddingRight: rotated ? "calc(var(--sab, 0px) + 72px)" : "calc(var(--sar, 0px) + 72px)",
            }}>
            <Button onClick={exitFs} aria-label={tr("返回")}
              className="mobile-fs-btn hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
              <IBack size={19} />
            </Button>
            <span className="mobile-fs-title">{meta.title}</span>
            {kind === "video" && episodes.length > 0 && (
              <span className="mobile-fs-ep-pill">{tr("第 {0}/{1} 集", curEp, episodes.length)}</span>
            )}
          </div>
          <div className="mobile-fs-bottom-scrim" aria-hidden="true" />
        </>
      )}

      {/* 移动端全屏进度条（位于控制行上方，无重叠，闲置横拖画面可自动唤起） */}
      {!isDesktop && fs && (!idle || scrubbing) && (
        <div
          className="absolute inset-x-0 z-30"
          style={{
            bottom: idle ? fsBottomBase : `calc(${fsBottomBase} + 50px)`,
            paddingLeft: fsSafeLeft,
            paddingRight: fsSafeRight,
            height: 36,
            transition: "bottom .2s cubic-bezier(.2,0,0,1)",
          }}>
          <div ref={barRef} data-seek-bar data-scrubbing={scrubbing || undefined} className="relative h-full" style={{ touchAction: "none" }}
            onPointerDown={onBarDown} onPointerMove={onBarMove} onPointerUp={(e) => onBarUp(e, false)} onPointerCancel={(e) => onBarUp(e, true)}>
            <div className="absolute inset-x-0 top-1/2 -translate-y-1/2 rounded-full overflow-hidden"
              style={{
                height: scrubbing ? 7 : 3,
                background: scrubbing ? "rgba(255,255,255,.32)" : "rgba(255,255,255,.26)",
                boxShadow: scrubbing ? "0 2px 12px rgba(0,0,0,.5)" : "none",
                transition: "height .16s cubic-bezier(.2,0,0,1), background-color .16s ease, box-shadow .16s ease",
              }}>
              <PlaybackProgress clock={playbackClock} duration={duration} preview={activePct} className="h-full rounded-full bg-white"
                style={{
                  boxShadow: scrubbing ? "0 0 12px rgba(255,255,255,.55)" : "none",
                  transition: scrubbing ? "none" : "width .25s linear",
                }} />
            </div>
            <PlaybackProgress clock={playbackClock} duration={duration} preview={activePct} position
              className="absolute top-1/2 rounded-full bg-white pointer-events-none"
              style={{
                width: scrubbing ? 15 : 9,
                height: scrubbing ? 15 : 9,
                transform: "translate(-50%, -50%)",
                boxShadow: scrubbing ? "0 0 0 4px rgba(255,255,255,.26), 0 2px 8px rgba(0,0,0,.6)" : "0 0 8px rgba(0,0,0,.55)",
                transition: scrubbing ? "width .14s ease, height .14s ease, box-shadow .14s ease" : "left .25s linear, width .14s ease, height .14s ease, box-shadow .14s ease",
              }} />
            {scrubbing && activePct !== null && (
              <div className="absolute left-1/2 -translate-x-1/2 -top-9 px-3 py-1 rounded-full hg-chip-strong backdrop-blur-md text-[13px] font-bold tabular-nums whitespace-nowrap pointer-events-none elev-2"
                style={{ boxShadow: "0 4px 16px rgba(0,0,0,.45), inset 0 0 0 1px rgba(255,255,255,.14)" }}>
                <span className="text-white">{fmtTime(activePct * (duration || 0))}</span>
                <span className="hg-ink-4 font-medium"> / {fmtTime(duration)}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 移动端：沉浸全屏（安卓 WebView 不支持 Fullscreen API，改用应用内沉浸层） */}
      {!isDesktop && fs && !idle && (
        <>
          <div className="mobile-fs-controls absolute inset-x-0 z-40 flex items-center"
            style={{
              bottom: fsBottomBase,
              paddingLeft: fsSafeLeft,
              paddingRight: fsSafeRight,
            }}>
            <Button onClick={() => videoRef.current?.toggle()} aria-label={paused ? tr("播放") : tr("暂停")}
              className="mobile-fs-btn hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
              {paused ? <IPlayF size={18} /> : <IPauseF size={17} />}
            </Button>
            <PlaybackTime clock={playbackClock} duration={duration} padMinutes className="mobile-fs-time shrink-0 text-[12px] font-semibold hg-ink-2 tabular-nums" />
            <div className="ml-auto flex items-center gap-2 shrink-0">
              {kind === "video" && capabilities.detail.episodes && episodes.length > 1 && (
                <Button onClick={() => setPanel("episodes")} aria-label={tr("选集")}
                  className="mobile-fs-pill hg-chip shrink-0 flex items-center gap-1 px-3 h-9 rounded-full text-[12.5px] font-semibold hg-ink-2 pressable">
                  <IList size={15} /><span>{tr("选集")}</span>
                </Button>
              )}
              <Button
                aria-label={tr("切换倍速，当前 {0} 倍", effRate)}
                onClick={() => {
                  const seq = [1, 1.25, 1.5, 2];
                  const i = seq.indexOf(rate);
                  setRate(seq[(i + 1) % seq.length]);
                }}
                className={`mobile-fs-pill shrink-0 flex items-center gap-1 px-3 h-9 rounded-full text-[13px] font-bold pressable ${effRate !== 1 ? "bg-white text-[#191919]" : "hg-chip hg-ink-2"}`}>
                <IBoltF size={12} />{effRate}x
              </Button>
              <Button onClick={exitFs} aria-label={tr("退出全屏")}
                className="mobile-fs-exit mobile-fs-btn hg-chip shrink-0 w-9 h-9 rounded-full flex items-center justify-center pressable">
                <ICompress size={17} />
              </Button>
            </div>
          </div>
        </>
      )}

      {canDownload && active && download?.key === downloadKey && (
        <Suspense fallback={null}>
          <DownloadPanel context={download.context} onClose={() => setDownload(null)} />
        </Suspense>
      )}

      {/* 选集 / 评论：桌面停靠在右侧（画面让位），移动端底部弹层 */}
      {isDesktop ? (
        <div className={`desktop-dock-panel ${panel ? "is-open" : ""}`}>
          <div className="desktop-dock-inner">
            <Suspense fallback={<PanelFallback />}>
              {panel === "detail" ? detailBody(() => setPanel(null)) : panel === "episodes" && capabilities.detail.episodes ? (
                <EpisodesPanel videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={() => setPanel(null)} />
              ) : panel === "comments" && capabilities.detail.comments ? (
                <CommentsPanel videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={() => setPanel(null)} />
              ) : null}
            </Suspense>
          </div>
        </div>
      ) : (
        <>
          <Sheet open={active && panel === "more"} label={tr("播放设置")} z={`playback-settings-overlay feed-panel-overlay${landscapeStage ? " is-landscape-drawer" : ""}`} onClose={() => setPanel(null)}>
            <PlaybackSettingsPanel
              rate={rate} onRate={(value) => { setRate(value); videoRef.current?.rate(value); }}
              preferHevc={preferHevc} onPreferHevc={setPreferHevc}
              portraitFit={portraitFit} onPortraitFit={setPortraitFit}
              onClose={() => setPanel(null)} />
            {qualityPicker && <div className="mx-4 mb-4 flex items-center justify-between gap-3 rounded-xl bg-s2 px-3 py-2">
              <span className="text-[14px] text-on">{tr("清晰度")}</span>
              {qualityPicker}
            </div>}
          </Sheet>

          {/* 评论：移动端底部弹层（横屏全屏切右侧抽屉） */}
          <Sheet open={active && panel === "comments" && capabilities.detail.comments} z={`feed-panel-overlay${landscapeStage ? " is-landscape-drawer" : ""}`} onClose={() => setPanel(null)}>
            <div className="feed-comments-sheet">
              {panel === "comments" && capabilities.detail.comments && (
                <Suspense fallback={<PanelFallback />}>
                  <CommentsPanel videoId={curId} ep={curEp} total={meta.comment} kind={kind} onClose={() => setPanel(null)} />
                </Suspense>
              )}
            </div>
          </Sheet>

          {/* 图文正文 */}
          <Sheet open={active && panel === "article"} z={`feed-panel-overlay${landscapeStage ? " is-landscape-drawer" : ""}`} onClose={() => setPanel(null)}>
            <div className="feed-article-sheet">
              {panel === "article" && (
                <Suspense fallback={<PanelFallback />}>
                  <ArticlePanel title={meta.title} html={articleHtml} cover={meta.cover} hot={post?.hot} onClose={() => setPanel(null)} />
                </Suspense>
              )}
            </div>
          </Sheet>

          <Sheet open={active && (panel === "detail" || (panel === "episodes" && capabilities.detail.episodes))} z={`feed-panel-overlay${landscapeStage ? " is-landscape-drawer" : ""}`} label={panel === "detail" ? tr("视频详情") : tr("选集")} onClose={() => setPanel(null)}>
            <div className="video-details-sheet">
              {/* 双栏抽屉：详情 / 选集 */}
              <div className="shrink-0 flex items-center gap-2 px-4 pb-2">
                {capabilities.detail.episodes ? (
                  <SegmentedControl className="flex-1" aria-label={tr("剧集面板")} activeIndex={panel === "detail" ? 0 : 1}>
                    {([["detail", tr("详情")], ["episodes", tr("选集")]] as const).map(([k, l]) => (
                      <Button aria-pressed={panel === k} key={k} onClick={() => setPanel(k)}>{l}</Button>
                    ))}
                  </SegmentedControl>
                ) : (
                  <span className="flex-1 text-[15px] font-bold text-on">{tr("视频详情")}</span>
                )}
                <Button onClick={() => setPanel(null)} aria-label={tr("关闭")}
                  className="ios-icon-button">
                  <IClose size={15} />
                </Button>
              </div>

              {panel === "detail" || (panel === "episodes" && capabilities.detail.episodes) ? (
                capabilities.detail.episodes ? (
                  <PanelSwipeArea panel={panel} onChange={setPanel} rotated={rotated} allowPullDownClose={!landscapeStage}>
                    <Suspense fallback={<PanelFallback />}>
                      {panel === "episodes" ? (
                        <EpisodesPanel bare videoId={curId} episodes={episodes} current={curEp} onPick={pickEp} onClose={() => setPanel(null)} />
                      ) : detailBody()}
                    </Suspense>
                  </PanelSwipeArea>
                ) : (
                  <Suspense fallback={<PanelFallback />}>{detailBody()}</Suspense>
                )
              ) : null}
            </div>
          </Sheet>
        </>
      )}
    </>
  );
}

export function FeedMobileTopTools({
  isDesktop, controlsLocked, active, fs, idle, rotated, clean, currentQuality, searchLabel, onSearch,
}: {
  isDesktop: boolean;
  controlsLocked: boolean;
  active: boolean;
  fs: boolean;
  idle: boolean;
  rotated: boolean;
  clean: boolean;
  currentQuality: "HD" | "SD" | null;
  searchLabel?: string;
  onSearch?: () => void;
}) {
  if (isDesktop || controlsLocked || !active || (fs && idle) || (!fs && clean)) return null;
  return (
    <div className="feed-mobile-top-tools absolute z-40 flex items-center gap-2"
      style={{
        top: rotated ? 12 : "calc(var(--sat, 0px) + 6px)",
        right: rotated ? "calc(var(--sab, 0px) + 12px)" : "calc(var(--sar, 0px) + 12px)",
      }}>
      {onSearch && !fs && <Button type="button" aria-label={searchLabel ?? tr("搜索")} onClick={onSearch} className="feed-context-search pressable">
        <ISearch size={14} /><span>{searchLabel ?? tr("搜索")}</span>
      </Button>}
      {currentQuality && <span className="feed-current-quality" aria-label={tr("当前清晰度：{0}", currentQuality === "HD" ? tr("高清") : tr("标清"))}>{currentQuality}</span>}
    </div>
  );
}
