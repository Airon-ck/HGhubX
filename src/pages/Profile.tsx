import DownloadPanel from "../components/DownloadPanel";
import { Button, SegmentedControl, Surface } from "../components/ios/controls";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, isMacos, APP_VERSION, fmt, fmtTime, isMobile, platform } from "../api";
import type { Detail } from "../types";
import { useStore } from "../store";
import { Avatar, Empty, Modal } from "../components/ui";
import { MediaCard } from "../components/cards";
import { CollectionLink, CollectionLinks } from "../components/CollectionLink";
import { IChevR, IClock, IDownload, IHeart, ILogout, ISettings, IStar, IUser, IUserF } from "../icons";

const PAGE_SIZE = 12;
type Entry = { detail?: Detail; failed?: boolean };
type Job = { id: number; request: number; line: number };

/* 我的：结构固定（资料卡 + 我的收藏 / 观看历史）。
   收藏与观看记录都存在本地，所以未登录也照常展示；未登录时资料卡本身就是登录入口。 */
export default function Profile({ wide, active = true }: { wide: boolean; active?: boolean }) {
  const { user, setLoginOpen, logout, history, favs, likes, clearHistory, push, persistenceError, retryPersist } = useStore();
  const [downloadOpen, setDownloadOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [tab, setTab] = useState<"fav" | "like" | "history">("fav");
  const [entries, setEntries] = useState<Record<number, Entry>>({});
  const [favoritePage, setFavoritePage] = useState(1);
  const [likePage, setLikePage] = useState(1);
  const [historyPage, setHistoryPage] = useState(1);
  const [reload, setReload] = useState(0);
  const cache = useRef(new Map<number, Detail>());
  const queue = useRef<Job[]>([]);
  const running = useRef(new Set<Job>());
  const request = useRef(0);
  const line = useRef(0);
  const mounted = useRef(false);
  const activeRef = useRef(active);
  activeRef.current = active;

  const favoritePages = Math.max(1, Math.ceil(favs.length / PAGE_SIZE));
  const likePages = Math.max(1, Math.ceil(likes.length / PAGE_SIZE));
  const historyPages = Math.max(1, Math.ceil(history.length / PAGE_SIZE));
  const pages = tab === "fav" ? favoritePages : tab === "like" ? likePages : historyPages;
  const page = Math.min(tab === "fav" ? favoritePage : tab === "like" ? likePage : historyPage, pages);
  const setPage = tab === "fav" ? setFavoritePage : tab === "like" ? setLikePage : setHistoryPage;
  const pageLabel = tab === "fav" ? "收藏" : tab === "like" ? "点赞" : "历史";
  const entryLabel = tab === "history" ? "记录" : pageLabel;
  const listTitle = tab === "fav" ? "我的收藏" : tab === "like" ? "我的点赞" : "观看历史";
  const total = tab === "fav" ? favs.length : tab === "like" ? likes.length : history.length;
  const ids = tab === "history"
    ? history.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE).map((h) => h.id)
    : (tab === "fav" ? favs : likes).slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const idsKey = ids.join(",");
  // 切回缓存页时直接使用详情，不先闪现加载占位。
  const detailOf = (id: number) => entries[id]?.detail ?? cache.current.get(id);
  const cards = ids.flatMap((id) => {
    const detail = detailOf(id);
    return detail ? [detail] : [];
  });
  const loading = active && ids.some((id) => !detailOf(id) && !entries[id]?.failed);
  /** 观看记录里这条的进度（收藏页没有） */
  const progressOf = (id: number) => (tab === "history" ? history.find((h) => h.id === id) : undefined);

  // 在途请求不能中止；跨页共用并发预算，停止派发旧队列并忽略旧响应。
  const pump = useCallback(function drain() {
    while (mounted.current && activeRef.current && running.current.size < 4 && queue.current.length) {
      const job = queue.current.shift()!;
      const cached = cache.current.get(job.id);
      if (cached) {
        if (job.request === request.current) setEntries((current) => ({ ...current, [job.id]: { detail: cached } }));
        continue;
      }
      running.current.add(job);
      api.video(job.id).then((detail) => {
        if (!detail || detail.id !== job.id) throw new Error("详情不可用");
        if (!mounted.current || job.line !== line.current) return;
        cache.current.set(job.id, detail);
        if (job.request === request.current) {
          setEntries((current) => ({ ...current, [job.id]: { detail } }));
        }
      }).catch(() => {
        if (mounted.current && job.line === line.current && job.request === request.current) {
          setEntries((current) => ({ ...current, [job.id]: { failed: true } }));
        }
      }).finally(() => {
        running.current.delete(job);
        drain();
      });
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    const changeLine = () => {
      line.current++;
      request.current++;
      queue.current = [];
      cache.current.clear();
      setEntries({});
      setReload((value) => value + 1);
    };
    window.addEventListener("hg:line-changed", changeLine);
    return () => {
      mounted.current = false;
      request.current++;
      queue.current = [];
      window.removeEventListener("hg:line-changed", changeLine);
    };
  }, []);

  useEffect(() => {
    setFavoritePage((current) => Math.min(current, favoritePages));
    setLikePage((current) => Math.min(current, likePages));
    setHistoryPage((current) => Math.min(current, historyPages));
  }, [favoritePages, likePages, historyPages]);

  useEffect(() => { if (!active) setClearOpen(false); }, [active]);

  useEffect(() => {
    const version = ++request.current;
    if (!active) { queue.current = []; return; }
    const currentIds = idsKey ? idsKey.split(",").map(Number) : [];
    setEntries(Object.fromEntries(currentIds.map((id) => [id, { detail: cache.current.get(id) }])));
    queue.current = currentIds.filter((id) => !cache.current.has(id))
      .map((id) => ({ id, request: version, line: line.current }));
    pump();
    return () => { request.current++; queue.current = []; };
  }, [idsKey, tab, reload, pump, active]);

  const retry = (id: number) => {
    if (!activeRef.current) return;
    if ([...queue.current, ...running.current].some((job) => job.id === id && job.request === request.current)) return;
    setEntries((current) => ({ ...current, [id]: {} }));
    queue.current.push({ id, request: request.current, line: line.current });
    pump();
  };

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      {downloadOpen && active && <DownloadPanel onClose={() => setDownloadOpen(false)} />}
      <div className="ios-page-heading shrink-0 px-4 flex items-center">
        <div className="ios-page-title text-on">我的</div>
        {isMacos && <Button aria-label="下载管理" onClick={() => setDownloadOpen(true)}
          className="ml-auto h-11 px-4 inline-flex items-center gap-2 rounded-(--r-ctl) border border-(--ios-edge) bg-s1 shadow-(--control-shadow) text-[14px] font-medium text-on pressable">
          <IDownload size={17} strokeWidth={1.7} />下载管理</Button>}
        {isMobile && (
          <Button onClick={() => push({ kind: "settings" })} aria-label="设置"
            className="ios-icon-button ml-auto">
            <ISettings size={17} strokeWidth={1.7} />
          </Button>
        )}
      </div>

      <div className="ios-page-body flex-1 scroll-y px-4 pt-2 pb-24">
        {persistenceError && (
          <Surface role="alert" aria-label="本地数据未保存" className="p-4 mb-3 text-[13px] text-on">
            <p>{persistenceError}</p>
            <Button onClick={retryPersist} className="mt-2 h-9 px-4 rounded-(--r-ctl) bg-primary text-on-primary">重试保存</Button>
          </Surface>
        )}
        {/* 资料卡：已登录 / 未登录（点开登录抽屉） */}
        {user ? (
          <Surface className="ios-account-card flex items-center gap-3.5 a-rise">
            <Avatar size={56} name={user.nickname} hue={280} ring />
            <div className="flex-1 min-w-0">
              <div className="text-[16px] font-bold text-on truncate">{user.nickname}</div>
              <div className="text-[12px] text-mut mt-0.5">@{user.username} · ID {user.id}</div>
              <div className="flex flex-wrap gap-x-3 gap-y-1 mt-2 text-[12px] text-mut">
                <span>本机点赞 <b className="text-on">{likes.length}</b></span>
                <span>本机收藏 <b className="text-on">{favs.length}</b></span>
                <span>账号关注 <b className="text-on">{fmt(user.counts?.following)}</b></span>
              </div>
            </div>
            <Button onClick={async () => { await logout(); }}
              className="ios-icon-button" aria-label="退出登录">
              <ILogout size={17} />
            </Button>
          </Surface>
        ) : (
          <Button onClick={() => setLoginOpen(true)}
            className="ios-account-card w-full text-left flex items-center gap-3.5 pressable a-rise">
            <Avatar size={56} icon={<IUser size={26} />} hue={220} ring />
            <div className="flex-1 min-w-0">
              <div className="text-[16px] font-bold text-on">未登录</div>
              <div className="text-[12px] text-mut mt-0.5">点赞、收藏与观看记录保存在本机，未登录也可使用</div>
              <div className="flex flex-wrap gap-x-3 gap-y-1 mt-2 text-[12px] text-mut">
                <span>点赞 <b className="text-on">{likes.length}</b></span>
                <span>收藏 <b className="text-on">{favs.length}</b></span>
                <span>观看 <b className="text-on">{history.length}</b></span>
              </div>
            </div>
            <span className="flex items-center gap-0.5 h-8 pl-3 pr-2 rounded-full bg-primary text-on-primary text-[12px] font-semibold">
              登录<IChevR size={13} />
            </span>
          </Button>
        )}

        {/* 关注 / 我的主页 */}
        {user && (
          <CollectionLinks className="ios-profile-links mt-4">
            <CollectionLink icon={<IHeart size={18} />} title="我的关注" subtitle="关注作者的更新"
              onClick={() => push({ kind: "following" })} />
            <CollectionLink icon={<IUserF size={18} />} title="我的主页" subtitle="我的作品与资料"
              onClick={() => push({ kind: "user", id: user.id, name: user.nickname })} />
          </CollectionLinks>
        )}

        {/* 我的内容 */}
        <SegmentedControl className="mt-4" aria-label="我的内容" activeIndex={tab === "fav" ? 0 : tab === "like" ? 1 : 2}>
          {([["fav", "我的收藏"], ["like", "我的点赞"], ["history", "观看历史"]] as const).map(([k, l]) => (
            <Button aria-pressed={tab === k} key={k} onClick={() => setTab(k)}>{l}</Button>
          ))}
        </SegmentedControl>

        <div className="mt-3">
          {ids.length > 0 && (
            <div className="ios-profile-loading" role="status" aria-label="本页加载状态" aria-live="polite">
              {loading ? "正在加载本页…" : ""}
            </div>
          )}
          {ids.length ? (
            <div className={`ios-media-grid ${wide ? "is-wide" : ""}`} aria-busy={loading}>
              {ids.map((id) => {
                const c = detailOf(id);
                const progress = progressOf(id);
                const failed = entries[id]?.failed;
                return <div key={id} data-profile-id={id} className="ios-profile-item min-w-0">
                  {c ? <MediaCard title={c.title} cover={c.cover} score={c.score}
                  badge={c.is_finished ? "已完结" : `${c.episode_count} 集`}
                  subtitle={c.tags?.slice(0, 2).join(" · ")}
                  progress={progress ? `第 ${progress.ep} 集 · ${fmtTime(progress.t)}` : undefined}
                  onOpen={() => push({
                    kind: "feed", videoIds: cards.map(x => x.id), index: cards.findIndex(x => x.id === c.id),
                    title: listTitle, startEp: progress?.ep, startTime: progress?.t,
                  })} /> : (
                    <div className="ios-profile-placeholder" aria-hidden={failed ? undefined : true}>
                      <div className={`ios-profile-placeholder-art${failed ? " is-failed" : ""}`}>
                        {failed && <>
                          <span>{entryLabel} #{id} 暂时无法加载</span>
                          <Button aria-label={`重试${entryLabel} ${id}`}
                            onClick={() => retry(id)} className="h-9 px-4 rounded-(--r-ctl) bg-primary text-on-primary">重试</Button>
                        </>}
                      </div>
                      <span className="ios-profile-copy-space" aria-hidden="true" />
                    </div>
                  )}
                </div>;
              })}
            </div>
          ) : (
            <Empty icon={tab === "fav" ? <IStar size={24} /> : tab === "like" ? <IHeart size={24} /> : <IClock size={24} />}
              title={tab === "fav" ? "还没有收藏" : tab === "like" ? "还没有点赞" : "还没有观看记录"}
              sub={tab === "fav" ? "在剧集页点收藏，之后就能在这里找到" : tab === "like" ? "在剧集页点喜欢，之后就能在这里找到" : "看过的剧集会出现在这里"}
              action="去逛逛" onAction={() => push({ kind: "ranks" })} />
          )}
          {ids.length > 0 && (
            <nav aria-label={`${pageLabel}分页`} className="mt-4 flex flex-col items-center gap-2 text-[13px] text-mut">
              <p role="status">共 {total} 条{tab === "history" ? "观看记录" : pageLabel} · 第 {page} / {pages} 页</p>
              <div className="flex flex-wrap items-center justify-center gap-3">
                <Button disabled={page <= 1} onClick={() => setPage(page - 1)}
                  className="h-9 px-3 rounded-(--r-ctl) bg-s3 disabled:opacity-40">上一页</Button>
                <label className="flex items-center gap-2">跳至
                  <select aria-label={`${pageLabel}页码`} value={page} onChange={(event) => setPage(Number(event.target.value))}
                    onKeyDown={(event) => event.stopPropagation()}
                    className="h-9 rounded-(--r-ctl) bg-s3 text-on px-2">
                    {Array.from({ length: pages }, (_, index) => <option key={index + 1} value={index + 1}>第 {index + 1} 页</option>)}
                  </select>
                </label>
                <Button disabled={page >= pages} onClick={() => setPage(page + 1)}
                  className="h-9 px-3 rounded-(--r-ctl) bg-s3 disabled:opacity-40">下一页</Button>
              </div>
            </nav>
          )}
          {ids.length > 0 && tab === "history" && (
            <Button onClick={() => setClearOpen(true)} className="mt-3 w-full h-9 rounded-(--r-ctl) bg-s3 text-[13px] text-mut pressable">清空观看历史</Button>
          )}
        </div>

        <div className="text-center text-[12px] text-dim mt-5">HGhubX {APP_VERSION} · {platform === "android" ? "Android" : platform === "ios" ? "iOS" : platform === "macos" ? "macOS" : platform === "linux" ? "Linux" : "Windows"} 客户端</div>
      </div>
      <Modal open={clearOpen} onClose={() => setClearOpen(false)} label="清空观看历史" width={360}>
        <div className="p-5">
          <h2 className="text-[16px] font-bold text-on">清空观看历史？</h2>
          <p className="mt-2 text-[13px] text-mut">将删除本机全部 {history.length} 条观看记录和续播进度，无法撤销。账号、收藏和点赞会保留。</p>
          <div className="flex gap-3 mt-5">
            <Button onClick={() => setClearOpen(false)} className="flex-1 h-10 rounded-(--r-ctl) bg-s3">取消</Button>
            <Button variant="danger" onClick={() => { clearHistory(); setClearOpen(false); }} className="flex-1 h-10 rounded-(--r-ctl)">确认清空</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
