import { Button, Form, Input } from "./ios/controls";
import { Loader } from "./ios/effects";
import { useEffect, useRef, useState } from "react";
import { api, fmt } from "../api";
import { useStore } from "../store";
import type { Post, VideoCard } from "../types";
import { MediaCard, Masonry } from "./cards";
import { Empty, Img } from "./ui";
import { IBack, IClose, IFireF, ISearch } from "../icons";

/** 栏目内就地搜索：不跳转全局搜索页，在当前栏目内直接搜索并就地展示结果。
 *  kind="post" 走 type=post（帖子，默认称谓吃瓜帖），kind="video" 走 type=video（短剧）。 */
export function InplaceSearch({ kind, postLabel = "吃瓜帖", scope, onOpenVideo, onOpenPost, onClose, wide }: {
  kind: "video" | "post";
  /** post 搜索里的内容称谓，默认沿用「吃瓜帖」，博客页可传「博客帖子」。 */
  postLabel?: string;
  /** 视频搜索范围；原创频道只显示 is_original=1 的条目。 */
  scope?: "original";
  onOpenVideo?: (v: VideoCard, list: VideoCard[]) => void;
  onOpenPost?: (p: Post) => void;
  onClose: () => void;
  wide?: boolean;
}) {
  const { lineEpoch } = useStore();
  const requestScope = `${lineEpoch}:${kind}:${scope ?? ""}`;
  const currentScope = useRef(requestScope);
  currentScope.current = requestScope;
  const previousScope = useRef(requestScope);
  const [q, setQ] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [items, setItems] = useState<VideoCard[]>([]);
  const [posts, setPosts] = useState<Post[]>([]);
  const [page, setPage] = useState(0);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [failedPage, setFailedPage] = useState<number | null>(null);
  const busy = useRef(false);
  const pendingKeyword = useRef("");
  const pendingPage = useRef(0);
  const rawSeen = useRef(new Set<number>());
  /* 请求序号：新关键词或清空时自增，过期请求的结果直接丢弃 */
  const seqRef = useRef(0);
  useEffect(() => {
    if (previousScope.current !== requestScope) {
      previousScope.current = requestScope;
      setItems([]); setPosts([]); setPage(0); setPages(1); setErr(null); setFailedPage(null);
      if (submitted) void run(submitted, 1);
    }
    return () => { seqRef.current++; busy.current = false; };
  }, [requestScope]);
  const close = () => { seqRef.current++; busy.current = false; onClose(); };

  const run = async (keyword: string, p: number) => {
    if ((busy.current && (p > 1 || (keyword === pendingKeyword.current && pendingPage.current === 1))) || (p > 1 && p > pages)) return;
    const seq = p === 1 ? ++seqRef.current : seqRef.current;
    const context = requestScope;
    const valid = () => seq === seqRef.current && currentScope.current === context;
    if (p === 1) rawSeen.current.clear();
    pendingKeyword.current = keyword;
    pendingPage.current = p;
    busy.current = true;
    setLoading(true);
    setErr(null);
    setFailedPage(null);
    try {
      const res = kind === "post"
        ? await api.searchPosts(keyword, p, 20)
        : await api.search(keyword, p, 20, "video");
      if (!valid()) return;
      const list = res?.items;
      if (!Array.isArray(list) || list.some(item => !item || !Number.isFinite(item.id))) {
        throw new Error("搜索结果暂不可用，请重试");
      }
      const pagination = res.pagination;
      if (pagination && (pagination.page !== p || !Number.isInteger(pagination.pages) || pagination.pages < 0 ||
        (pagination.pages < p && !(p === 1 && pagination.pages === 0 && !list.length)))) {
        throw new Error("服务器返回的页码异常，请重试或切换线路");
      }
      // 用过滤前的 ID 判断重复页，连续没有原创匹配的正常批次仍能继续翻页。
      if (p > 1 && list.length > 0 && list.every(item => rawSeen.current.has(item.id))) {
        throw new Error("这一页没有返回新的内容，请重试或切换线路");
      }
      if (kind === "post") {
        setPosts((prev) => {
          const base = p === 1 ? [] : prev;
          const seen = new Set(base.map((x) => x.id));
          return [...base, ...(list as unknown as Post[]).filter((x) => {
            if (seen.has(x.id)) return false;
            seen.add(x.id);
            return true;
          })];
        });
      } else {
        const videos = list as VideoCard[];
        const scoped = scope === "original" ? videos.filter((v) => v.is_original === 1) : videos;
        setItems((prev) => {
          const base = p === 1 ? [] : prev;
          const seen = new Set(base.map((x) => x.id));
          return [...base, ...scoped.filter((x) => {
            if (seen.has(x.id)) return false;
            seen.add(x.id);
            return true;
          })];
        });
      }
      list.forEach(item => rawSeen.current.add(item.id));
      setPage(p);
      setPages(pagination ? Math.max(p, pagination.pages) : p);
      setErr(null);
    } catch (e) {
      if (!valid()) return;
      setErr((e as Error).message || "搜索失败");
      setFailedPage(p);
    } finally {
      if (valid()) {
        busy.current = false;
        setLoading(false);
      }
    }
  };

  const submit = (k: string) => {
    const kk = k.trim();
    if (!kk || (busy.current && kk === pendingKeyword.current && pendingPage.current === 1)) return;
    setSubmitted(kk);
    setItems([]);
    setPosts([]);
    setPage(0);
    setPages(1);
    setErr(null);
    setFailedPage(null);
    run(kk, 1);
  };

  const count = kind === "post" ? posts.length : items.length;
  const videoLabel = scope === "original" ? "原创" : "短剧";

  return (
    <div className="ios-page absolute inset-0 z-20 bg-bg flex flex-col">
      <div className="shrink-0 px-4 pb-3 flex items-center gap-2.5 bg-s1" style={{ paddingTop: "calc(var(--sat, 0px) + 12px)" }}>
        <Button onClick={close} className="w-9 h-9 rounded-full flex items-center justify-center text-on hover:bg-s3 pressable" aria-label="退出搜索"><IBack size={19} /></Button>
        <Form className="flex-1 flex items-center gap-2 h-11 rounded-(--r-ctl) bg-s3 px-3.5 focus-within:bg-s4 transition-colors"
          onSubmit={(e) => { e.preventDefault(); submit(q); }}>
          <ISearch size={17} className="text-mut shrink-0" />
          <Input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={kind === "post" ? `搜索${postLabel}…` : `搜索${videoLabel}…`}
            className="flex-1 min-w-0 bg-transparent text-[14px] text-on placeholder-dim outline-none" />
          {q && <Button aria-label="关闭" type="button" onClick={() => { seqRef.current++; busy.current = false; setLoading(false); setErr(null); setQ(""); setSubmitted(""); setItems([]); setPosts([]); }} className="w-5 h-5 rounded-full bg-s4 flex items-center justify-center text-mut pressable"><IClose size={11} /></Button>}
        </Form>
      </div>

      <div className="flex-1 scroll-y px-4 pt-3 pb-8">
        {!submitted ? (
          <div className="flex justify-center py-20"><span className="text-[13px] text-mut">{kind === "post" ? `输入关键词，在本栏目内搜索${postLabel}` : `输入关键词，在本栏目内搜索${videoLabel}`}</span></div>
        ) : loading && !count ? (
          <div className="flex justify-center py-12"><Loader className="w-8 h-8 spinner" /></div>
        ) : count ? (
          kind === "post" ? (
            <>
              <div className="text-[12px] text-mut mb-2.5">「{submitted}」共 <span className="text-primary font-bold">{count}</span> 条{postLabel}</div>
              <div className={`ios-media-grid ${wide ? "is-wide" : ""}`}>
                {posts.map((post) => (
                  <MediaCard key={post.id} title={post.title} cover={post.cover} subtitle={`${fmt(post.hot)} 次浏览`} onOpen={() => onOpenPost?.(post)} />
                ))}
              </div>
            </>
          ) : (
            <>
              <div className="text-[12px] text-mut mb-2.5">「{submitted}」共 <span className="text-primary font-bold">{count}</span> 条{videoLabel}</div>
              <Masonry videos={items} wide={wide} onOpen={(v) => onOpenVideo?.(v, items)} />
            </>
          )
        ) : (
          <Empty icon={<ISearch size={26} />}
            title={err ? "搜索加载失败" : page > 0 && page < pages ? `本批暂无符合条件的${kind === "post" ? postLabel : videoLabel}` : "没有找到相关内容"}
            sub={err || (page > 0 && page < pages ? "还有后续结果，可以继续加载" : "换个关键词试试")} />
        )}
        {submitted && <div className="flex flex-col items-center gap-2 py-4">
          {loading ? (count > 0 && <Loader className="w-6 h-6 spinner" />) : err ? <>
            {count > 0 && <p role="status" className="text-[12px] text-mut">{err}</p>}
            <Button onClick={() => run(submitted, failedPage ?? page + 1)} className="px-5 h-9 rounded-(--r-ctl) bg-s3 text-[13px] text-on/85">重试</Button>
          </> : page > 0 && page < pages ? (
            <Button onClick={() => run(submitted, page + 1)} className="px-5 h-9 rounded-(--r-ctl) bg-s3 text-[13px] text-on/85 pressable">加载更多</Button>
          ) : count > 0 && <span className="text-[12px] text-dim">— 已经到底啦 —</span>}
        </div>}
      </div>
    </div>
  );
}
