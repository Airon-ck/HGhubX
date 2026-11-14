import { Button, Surface } from "../components/ios/controls";
import { Loader } from "../components/ios/effects";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, fmt } from "../api";
import type { Pagination, TopicCard, TagGroup, VideoCard } from "../types";
import { useStore } from "../store";
import { Masonry } from "../components/cards";
import { InplaceSearch } from "../components/InplaceSearch";
import { Empty, Img } from "../components/ui";
import { IBack, IGrid, IGlobe, IRefresh, ISearch } from "../icons";

const TopicIcon = IGrid;
const TagIcon = IGlobe;

type BrowsePage<T> = { items: T[]; pagination?: Pagination; topic?: TopicCard; related?: TopicCard[] };
type BrowseState<T> = { items: T[]; page: number; pages: number; loading: boolean; err: string; response?: BrowsePage<T> };

// 三种列表共用请求生命周期，避免刷新、换栏目或切线路后混入旧响应。
function useBrowsePages<T extends { id: number }>(identity: string, fetchPage: (page: number) => Promise<BrowsePage<T>>) {
  const { lineEpoch, toast } = useStore();
  const key = `${lineEpoch}:${identity}`;
  const keyRef = useRef(key);
  keyRef.current = key;
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;
  const toastRef = useRef(toast);
  toastRef.current = toast;
  const initial: BrowseState<T> = { items: [], page: 0, pages: 1, loading: true, err: "" };
  const [state, setState] = useState(initial);
  const current = useRef(state);
  const version = useRef(0);
  const busy = useRef(false);
  const failed = useRef<{ page: number; replace: boolean } | null>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const publish = useCallback((patch: Partial<BrowseState<T>>) => {
    current.current = { ...current.current, ...patch };
    setState(current.current);
  }, []);

  const run = useCallback(async (page: number, replace: boolean) => {
    if (busy.current) return;
    busy.current = true;
    const request = ++version.current;
    const requestKey = keyRef.current;
    const alive = () => request === version.current && requestKey === keyRef.current;
    publish({ loading: true, err: "" });
    try {
      const response = await fetchRef.current(page);
      if (!alive()) return;
      if (!response || !Array.isArray(response.items) || response.items.some(item => !item || !Number.isFinite(item.id))) {
        throw new Error("列表数据不可用，请重试");
      }
      const pagination = response.pagination;
      if (pagination && (pagination.page !== page || !Number.isInteger(pagination.pages) || pagination.pages < 0 ||
        (pagination.pages < page && !(page === 1 && pagination.pages === 0 && !response.items.length)))) {
        throw new Error("服务器返回的页码异常，请重试或切换线路");
      }
      const pages = pagination ? Math.max(page, pagination.pages) : page;
      const base = replace ? [] : current.current.items;
      const seen = new Set(base.map(item => item.id));
      const additions = response.items.filter(item => {
        if (seen.has(item.id)) return false;
        seen.add(item.id);
        return true;
      });
      if ((!replace && !additions.length && response.items.length > 0) || (!response.items.length && page < pages)) {
        throw new Error("这一页没有返回新的内容，请重试或切换线路");
      }
      failed.current = null;
      publish({ items: [...base, ...additions], page, pages, response });
    } catch (error) {
      if (!alive()) return;
      const message = error instanceof Error ? error.message : "加载失败，请重试";
      failed.current = { page, replace };
      publish({ err: message });
      toastRef.current(message, "info");
    } finally {
      if (alive()) {
        busy.current = false;
        publish({ loading: false });
      }
    }
  }, [publish]);

  const loadMore = useCallback(() => {
    const { page, pages, err } = current.current;
    if (!err && page < pages) void run(page + 1, false);
  }, [run]);
  const retry = useCallback(() => {
    const attempt = failed.current;
    if (attempt) void run(attempt.page, attempt.replace);
  }, [run]);
  const refresh = useCallback(() => { void run(1, true); }, [run]);

  useEffect(() => {
    failed.current = null;
    publish({ items: [], page: 0, pages: 1, loading: true, err: "", response: undefined });
    void run(1, true);
    return () => { version.current++; busy.current = false; };
  }, [key, publish, run]);
  useEffect(() => {
    const element = sentinel.current;
    if (!element || state.loading || state.err || state.page >= state.pages) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) loadMore();
    }, { rootMargin: "600px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [key, state.loading, state.err, state.page, state.pages, loadMore]);
  return { ...state, sentinel, loadMore, retry, refresh };
}

function BrowseFooter({ loading, err, count, hasMore, onMore, onRetry }: {
  loading: boolean; err: string; count: number; hasMore: boolean; onMore: () => void; onRetry: () => void;
}) {
  if (loading) return count > 0 ? <div className="flex justify-center py-3"><Loader className="w-6 h-6 spinner" /></div> : null;
  if (err) return count > 0 ? <div className="py-3 text-center">
    <p role="status" className="text-[12px] text-mut mb-2">{err}</p>
    <Button onClick={onRetry} className="px-4 h-9 rounded-(--r-ctl) bg-s3 text-[13px] text-on">重试</Button>
  </div> : null;
  if (hasMore) return <div className="flex justify-center py-3">
    <Button onClick={onMore} className="px-4 h-9 rounded-(--r-ctl) bg-s3 text-[13px] text-on">加载更多</Button>
  </div>;
  return count > 0 ? <div className="text-center text-[12px] text-dim py-3">— 已经到底啦 —</div> : null;
}

/* ================= 专题列表页 ================= */
export function TopicsPage({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const { push } = useStore();
  const [searching, setSearching] = useState(false);
  const { items, loading, err, page, pages, sentinel, loadMore, retry, refresh } =
    useBrowsePages<TopicCard>("topics", page => api.topics(page, 20));

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 bg-s1" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="px-3 pt-2 pb-3 flex items-center gap-2.5">
          <Button aria-label="返回" onClick={onBack} className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></Button>
          <span className="text-[17px] font-bold text-on">专题</span>
          <span className="text-[12px] text-mut">{items.length} 个专辑</span>
          <Button onClick={() => setSearching(true)} aria-label="搜索短剧" className="ml-auto w-9 h-9 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><ISearch size={19} /></Button>
          <Button aria-label="刷新" onClick={refresh} disabled={loading} className="w-9 h-9 rounded-full flex items-center justify-center text-mut hover:bg-s3 pressable"><IRefresh size={16} /></Button>
        </div>
      </div>

      <div className="flex-1 scroll-y px-4 pt-3 pb-8">
        {loading && !items.length ? (
          <div className="flex justify-center py-12"><Loader className="w-8 h-8 spinner" /></div>
        ) : err && !items.length ? (
          <Empty icon={<TopicIcon size={26} />} title="专题加载失败" sub={err} action="重试" onAction={retry} />
        ) : items.length ? (
          <div className="grid grid-cols-2 gap-3">
            {items.map((t) => (
              <Button key={t.id} onClick={() => push({ kind: "topic", slug: t.slug, name: t.title })}
                className="ios-topic-card text-left overflow-hidden bg-s1 elev-1 pressable a-rise">
                <div className="relative w-full" style={{ paddingTop: "56%" }}>
                  <Img src={t.cover} />
                  <div className="absolute inset-0 bg-gradient-to-t from-black/70 via-transparent to-transparent" />
                  <span className="absolute bottom-2 left-2 px-2 py-0.5 rounded-full bg-black/55 backdrop-blur-sm text-[12px] font-semibold text-white/90">
                    {t.video_count ?? 0} 部
                  </span>
                </div>
                <div className="p-2.5">
                  <div className="text-[14px] font-semibold text-on clamp-1 leading-tight">{t.title}</div>
                  {t.intro && <div className="text-[12px] text-mut clamp-2 mt-1 leading-relaxed">{t.intro}</div>}
                </div>
              </Button>
            ))}
          </div>
        ) : (
          <Empty icon={<TopicIcon size={26} />} title="暂无专题" />
        )}
        <div ref={sentinel} className="h-8" />
        <BrowseFooter loading={loading} err={err} count={items.length} hasMore={page < pages} onMore={loadMore} onRetry={retry} />
        {wide && <div className="h-2" />}
      </div>
      {searching && <InplaceSearch kind="video" wide={wide} onClose={() => setSearching(false)} onOpenVideo={(v, list) => push({ kind: "feed", videoIds: list.map((x) => x.id), index: list.findIndex((x) => x.id === v.id), title: "搜索 · 专题" })} />}
    </div>
  );
}

/* ================= 专题详情页 ================= */
export function TopicPage({ slug, name, onBack, wide }: { slug: string; name: string; onBack: () => void; wide: boolean }) {
  const { push } = useStore();
  const [searching, setSearching] = useState(false);
  const { items: videos, response, loading, err, page, pages, sentinel, loadMore, retry } =
    useBrowsePages<VideoCard>(`topic:${slug}`, async page => {
      const result = await api.topic(slug, page, 20);
      if (!result?.videos) throw new Error("专题内容暂不可用，请重试");
      return { ...result.videos, topic: result.topic, related: result.related };
    });
  const topic = response?.topic;
  const related = response?.related || [];

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 bg-s1" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="px-3 pt-2 pb-3 flex items-center gap-2.5">
          <Button aria-label="返回" onClick={onBack} className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></Button>
          <div className="flex-1 min-w-0">
            <div className="text-[16px] font-bold text-on truncate">{topic?.title || name}</div>
            <div className="text-[12px] text-mut">{topic?.video_count ?? 0} 部 · {videos.length} 已加载</div>
          </div>
          <Button onClick={() => setSearching(true)} aria-label="搜索短剧" className="ml-auto w-9 h-9 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><ISearch size={19} /></Button>
        </div>
        {topic?.intro && <div className="px-4 pb-3 text-[12px] text-mut leading-relaxed clamp-3">{topic.intro}</div>}
      </div>

      <div className="flex-1 scroll-y px-4 pt-3 pb-8">
        {related.length > 0 && (
          <div className="mb-4">
            <div className="text-[13px] font-semibold text-on/80 mb-2">相关专题</div>
            <div className="scroll-x flex gap-2.5 snap-x">
              {related.map((r) => (
                <Button key={r.id} onClick={() => push({ kind: "topic", slug: r.slug, name: r.title })}
                  className="ios-topic-card w-[140px] shrink-0 text-left snap-start pressable">
                  <Surface className="ios-topic-art relative w-full overflow-hidden bg-s1 elev-1" style={{ paddingTop: "56%" }}>
                    <Img src={r.cover} />
                    <span className="absolute bottom-1.5 left-1.5 px-1.5 py-0.5 rounded-full bg-black/55 text-[12px] font-semibold text-white/90">{r.video_count ?? 0} 部</span>
                  </Surface>
                  <div className="mt-1.5 text-[12px] font-medium text-on clamp-1 leading-tight">{r.title}</div>
                </Button>
              ))}
            </div>
          </div>
        )}

        {loading && !videos.length ? (
          <div className="flex justify-center py-12"><Loader className="w-8 h-8 spinner" /></div>
        ) : err && !videos.length ? (
          <Empty icon={<TopicIcon size={26} />} title="加载失败" sub={err} action="重试" onAction={retry} />
        ) : videos.length ? (
          <Masonry videos={videos} wide={wide} onOpen={(v) => push({ kind: "feed", videoIds: videos.map((x) => x.id), index: videos.findIndex((x) => x.id === v.id), title: topic?.title || name })} />
        ) : (
          <Empty icon={<TopicIcon size={26} />} title="暂无内容" />
        )}
        <div ref={sentinel} className="h-8" />
        <BrowseFooter loading={loading} err={err} count={videos.length} hasMore={page < pages} onMore={loadMore} onRetry={retry} />
        {wide && <div className="h-2" />}
      </div>
      {searching && <InplaceSearch kind="video" wide={wide} onClose={() => setSearching(false)} onOpenVideo={(v, list) => push({ kind: "feed", videoIds: list.map((x) => x.id), index: list.findIndex((x) => x.id === v.id), title: topic?.title || name })} />}
    </div>
  );
}

/* ================= 标签聚合页 ================= */
export function TagsPage({ onBack, wide }: { onBack: () => void; wide: boolean }) {
  const { push, toast } = useStore();
  const [searching, setSearching] = useState(false);
  const [groups, setGroups] = useState<TagGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  const load = useCallback(() => {
    setLoading(true);
    setErr("");
    api.tags()
      .then((r) => setGroups(r?.categories || []))
      .catch((e) => { setErr((e as Error).message || "加载失败"); toast((e as Error).message || "加载失败", "info"); })
      .finally(() => setLoading(false));
  }, [toast]);

  useEffect(() => { load(); /* eslint-disable-next-line */ }, []);

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 bg-s1" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="px-3 pt-2 pb-3 flex items-center gap-2.5">
          <Button aria-label="返回" onClick={onBack} className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></Button>
          <span className="text-[17px] font-bold text-on">标签</span>
          <Button onClick={() => setSearching(true)} aria-label="搜索短剧" className="ml-auto w-9 h-9 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><ISearch size={19} /></Button>
          <Button aria-label="刷新" onClick={load} className="w-9 h-9 rounded-full flex items-center justify-center text-mut hover:bg-s3 pressable"><IRefresh size={16} /></Button>
        </div>
      </div>

      <div className="flex-1 scroll-y px-4 pt-3 pb-8">
        {loading ? (
          <div className="flex justify-center py-12"><Loader className="w-8 h-8 spinner" /></div>
        ) : err && !groups.length ? (
          <Empty icon={<TopicIcon size={26} />} title="标签加载失败" sub={err} action="重试" onAction={load} />
        ) : groups.length ? (
          groups.map((g) => (
            <section key={g.name} className="mb-5 a-rise">
              <div className="flex items-center gap-2 mb-2.5">
                <span className="text-[14px] font-bold text-on">{g.name}</span>
                <span className="text-[12px] text-dim">{g.tags?.length || 0} 个</span>
              </div>
              <div className="flex flex-wrap gap-2">
                {g.tags.map((t) => (
                  <Button key={t.id} onClick={() => push({ kind: "tag", tag: t.name, name: t.name })}
                    className="ios-filter-pill flex items-center gap-1">
                    {t.name}
                    {!!t.hot_score && <span className="text-[12px] text-dim">{fmt(t.hot_score)}</span>}
                  </Button>
                ))}
              </div>
            </section>
          ))
        ) : (
          <Empty icon={<TopicIcon size={26} />} title="暂无标签" />
        )}
        {wide && <div className="h-2" />}
      </div>
      {searching && <InplaceSearch kind="video" wide={wide} onClose={() => setSearching(false)} onOpenVideo={(v, list) => push({ kind: "feed", videoIds: list.map((x) => x.id), index: list.findIndex((x) => x.id === v.id), title: "搜索 · 标签" })} />}
    </div>
  );
}

/* ================= 标签视频页 ================= */
export function TagPage({ tag, name, onBack, wide }: { tag: string; name: string; onBack: () => void; wide: boolean }) {
  const { push } = useStore();
  const [searching, setSearching] = useState(false);
  const { items, loading, err, page, pages, sentinel, loadMore, retry } =
    useBrowsePages<VideoCard>(`tag:${tag}`, page => api.tagVideos(tag, page, 20));

  return (
    <div className="ios-page absolute inset-0 bg-bg flex flex-col">
      <div className="shrink-0 bg-s1" style={{ paddingTop: "var(--sat, 0px)" }}>
        <div className="px-3 pt-2 pb-3 flex items-center gap-2.5">
          <Button aria-label="返回" onClick={onBack} className="w-10 h-10 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><IBack size={20} /></Button>
          <span className="text-[16px] font-bold text-on">{name}</span>
          <span className="text-[12px] text-mut">{items.length} 部</span>
          <Button onClick={() => setSearching(true)} aria-label="搜索短剧" className="ml-auto w-9 h-9 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable"><ISearch size={19} /></Button>
        </div>
      </div>

      <div className="flex-1 scroll-y px-4 pt-3 pb-8">
        {loading && !items.length ? (
          <div className="flex justify-center py-12"><Loader className="w-8 h-8 spinner" /></div>
        ) : err && !items.length ? (
          <Empty icon={<TopicIcon size={26} />} title="加载失败" sub={err} action="重试" onAction={retry} />
        ) : items.length ? (
          <Masonry videos={items} wide={wide} onOpen={(v) => push({ kind: "feed", videoIds: items.map((x) => x.id), index: items.findIndex((x) => x.id === v.id), title: name })} />
        ) : (
          <Empty icon={<TopicIcon size={26} />} title="该标签下暂无内容" />
        )}
        <div ref={sentinel} className="h-8" />
        <BrowseFooter loading={loading} err={err} count={items.length} hasMore={page < pages} onMore={loadMore} onRetry={retry} />
        {wide && <div className="h-2" />}
      </div>
      {searching && <InplaceSearch kind="video" wide={wide} onClose={() => setSearching(false)} onOpenVideo={(v, list) => push({ kind: "feed", videoIds: list.map((x) => x.id), index: list.findIndex((x) => x.id === v.id), title: name })} />}
    </div>
  );
}
