import { useCallback, useEffect, useRef, useState } from "react";
import { downloadApi, type DownloadTask } from "../../shared/api/api";
import { Button, Input, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Empty, Modal } from "../../shared/ui/ui";
import { IClose, IDownload } from "../../shared/ui/icons";
import { N_, tr } from "../../shared/i18n";

export type DownloadContext = {
  sourceId: string; videoId: number; ep: number; title: string; source: "main" | "hevc"; height?: number;
  levels: { height: number; label: string }[]; hasHevc: boolean;
};
const labels: Record<string, string> = {
  queued: N_("等待下载"), preparing: N_("正在获取地址"), downloading: N_("正在下载"), merging: N_("正在合并视频"),
  pausing: N_("正在暂停"), cancelling: N_("正在取消"), paused: N_("已暂停"), interrupted: N_("上次下载已中断"),
  completed: N_("已完成"), cancelled: N_("已取消"), failed: N_("下载失败"),
};
const RUNNING = ["queued", "preparing", "downloading", "merging"];
const ACTIVE = [...RUNNING, "pausing", "cancelling"];
/** 状态色只表达三件事：进行中、已完成、出错；其余保持中性。 */
const tone = (status: string) => ACTIVE.includes(status) ? "primary"
  : status === "completed" ? "done" : ["failed", "interrupted"].includes(status) ? "error" : "idle";
const toneText = { primary: "text-primary", done: "text-mint", error: "text-danger", idle: "text-mut" } as const;
const toneFill = { primary: "bg-primary", done: "bg-mint", error: "bg-danger", idle: "bg-s4" } as const;
const formatBytes = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB`
  : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.max(0, bytes / 1024).toFixed(0)} KB`;
const fileName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() || path;
const errorText = (e: unknown) => e instanceof Error ? e.message : tr("下载操作失败，请重试");
const validHeight = (value: number | undefined): value is number => typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 16384;
const primaryAction = "h-9 px-4 rounded-(--r-ctl) bg-primary text-on-primary text-[13px] font-semibold pressable disabled:opacity-50";
const quietAction = "h-9 px-3 rounded-(--r-ctl) text-[13px] text-mut pressable disabled:opacity-50";
const pageAction = "h-9 px-3 rounded-(--r-ctl) bg-s3 text-[12px] text-on pressable disabled:opacity-50";
/** 有任务在跑时跟紧进度，否则放慢，避免面板打开时空转。 */
const ACTIVE_POLL = 1200;
const IDLE_POLL = 5000;
const CANCEL_CONFIRM_MS = 3000;

export default function DownloadPanel({ onClose, context }: { onClose: () => void; context?: DownloadContext }) {
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [joined, setJoined] = useState(false);
  const [page, setPage] = useState(1);
  const [confirmCancel, setConfirmCancel] = useState<string | null>(null);
  const [episode, setEpisode] = useState(context?.ep ?? 1);
  const [source, setSource] = useState<"main" | "hevc">(context?.source ?? "main");
  const [height, setHeight] = useState(() => validHeight(context?.height) && context?.levels.some(level => level.height === context.height)
    ? String(context.height) : "");
  const mounted = useRef(false);
  const sequence = useRef(0);
  const actions = useRef(new Set<string>());
  const submitting = useRef(false);
  const hasActive = useRef(false);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const next = await downloadApi.list();
      if (mounted.current && request === sequence.current) {
        hasActive.current = next.some(task => ACTIVE.includes(task.status));
        setTasks(next); setListError("");
      }
    } catch (e) {
      if (mounted.current && request === sequence.current) setListError(errorText(e));
    } finally {
      if (mounted.current && request === sequence.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    let live = true;
    let timer = 0;
    const tick = async () => {
      await refresh();
      if (live) timer = window.setTimeout(() => { void tick(); }, hasActive.current ? ACTIVE_POLL : IDLE_POLL);
    };
    void tick();
    return () => { live = false; mounted.current = false; sequence.current++; window.clearTimeout(timer); };
  }, [refresh]);
  useEffect(() => {
    if (!confirmCancel) return;
    const timer = window.setTimeout(() => setConfirmCancel(null), CANCEL_CONFIRM_MS);
    return () => window.clearTimeout(timer);
  }, [confirmCancel]);
  const pages = Math.max(1, Math.ceil(tasks.length / 20));
  const currentPage = Math.min(page, pages);
  useEffect(() => { setPage(p => Math.min(p, pages)); }, [pages]);
  const act = async (task: DownloadTask, action: "pause" | "resume" | "cancel" | "remove" | "reveal") => {
    if (actions.current.has(task.id)) return;
    actions.current.add(task.id); setBusy([...actions.current]); setActionError("");
    try { await downloadApi.action(task.id, action); await refresh(); }
    catch (e) { if (mounted.current) setActionError(errorText(e)); }
    finally { actions.current.delete(task.id); if (mounted.current) setBusy([...actions.current]); }
  };
  /** 取消会丢掉已下载的部分，所以第一次点击只进入确认态。 */
  const cancel = (task: DownloadTask) => {
    if (confirmCancel !== task.id) { setConfirmCancel(task.id); return; }
    setConfirmCancel(null); void act(task, "cancel");
  };
  const add = async () => {
    if (!context || submitting.current || joined) return;
    if (!Number.isInteger(episode) || episode < 1 || episode > 100000) { setActionError(tr("请输入有效的剧集编号")); return; }
    submitting.current = true; setSaving(true); setActionError("");
    try {
      const selectedHeight = height ? Number(height) : undefined;
      const requestedHeight = validHeight(selectedHeight) && levels.some(level => level.height === selectedHeight) ? selectedHeight : null;
      const task = await downloadApi.add({ videoId: context.videoId, ep: episode, title: context.title, source, height: requestedHeight, expectedSourceId: context.sourceId });
      if (mounted.current && task) { setJoined(true); setPage(1); await refresh(); }
    } catch (e) { if (mounted.current) setActionError(errorText(e)); }
    finally { submitting.current = false; if (mounted.current) setSaving(false); }
  };
  const levels = context?.source === source && context.ep === episode ? context.levels.filter((level, i, all) => validHeight(level.height) && all.findIndex(v => v.height === level.height) === i) : [];
  const chooseSource = (next: "main" | "hevc") => { if (saving || next === source) return; setSource(next); setHeight(""); setJoined(false); };

  return <Modal open onClose={onClose} width={720} label={tr("下载管理")}>
    <div className="p-4 flex flex-col max-h-[82dvh] min-w-0" onPointerDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}>
      <div className="flex items-center justify-between gap-3 mb-3 shrink-0">
        <div><h2 className="text-[18px] font-bold text-on">{tr("下载管理")}</h2><p className="text-[12px] text-mut mt-1">{tr("保存到本机，暂停后可随时继续")}</p></div>
        <Button aria-label={tr("关闭下载管理")} onClick={onClose} className="ios-icon-button"><IClose size={20} /></Button>
      </div>
      <div className="overflow-y-auto min-h-0 space-y-3">
        {context && <Surface className="p-4 space-y-4">
          <p className="text-[15px] font-semibold text-on break-words line-clamp-2">{context.title}</p>
          <div className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-3 items-end">
            <label className="ios-field"><span>{tr("剧集")}</span>
              <Input aria-label={tr("剧集")} type="number" inputMode="numeric" min={1} max={100000} value={episode || ""} disabled={saving}
                className="tabular-nums" onChange={e => { setEpisode(Number(e.target.value)); setHeight(""); setJoined(false); }} />
            </label>
            <label className="ios-field"><span>{tr("清晰度")}</span>
              <select aria-label={tr("下载清晰度")} disabled={saving} value={height} className="ios-input w-full bg-s1 disabled:opacity-60"
                onChange={e => { setHeight(e.target.value); setJoined(false); }}>
                <option value="">{tr("原始 / 最高可用画质")}</option>{levels.map(level => <option key={level.height} value={level.height}>{level.label}</option>)}
              </select>
            </label>
          </div>
          {context.hasHevc && <div className="ios-field"><span>{tr("编码源")}</span>
            <SegmentedControl aria-label={tr("下载编码源")} activeIndex={source === "hevc" ? 1 : 0}>
              <Button aria-pressed={source === "main"} disabled={saving} onClick={() => chooseSource("main")}>{tr("主源")}</Button>
              <Button aria-pressed={source === "hevc"} disabled={saving} onClick={() => chooseSource("hevc")}>{tr("HEVC 编码")}</Button>
            </SegmentedControl>
          </div>}
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => void add()} disabled={saving || joined} className="h-11 px-5 rounded-(--r-ctl) bg-primary text-on-primary text-[14px] font-semibold pressable disabled:opacity-50">
              <span className="inline-flex items-center gap-2"><IDownload size={17} strokeWidth={1.8} />{saving ? tr("等待选择保存位置…") : joined ? tr("已加入下载") : tr("选择位置并下载")}</span>
            </Button>
            {joined && <p role="status" className="text-[12px] text-mut">{tr("进度见下方列表")}</p>}
          </div>
        </Surface>}
        {listError && <Surface role="alert" className="p-3 text-[13px]">
          <p className="text-danger">{listError}</p>
          <Button className={`${pageAction} mt-2`} onClick={() => { setActionError(""); void refresh(); }}>{tr("重试读取")}</Button>
        </Surface>}
        {actionError && <Surface role="alert" className="p-3 text-[13px] flex items-start justify-between gap-3">
          <p className="text-danger min-w-0 break-words">{actionError}</p>
          <Button className={`${quietAction} shrink-0 -my-1`} onClick={() => setActionError("")}>{tr("关闭提示")}</Button>
        </Surface>}
        {loading && <p role="status" className="py-6 text-center text-[13px] text-mut">{tr("正在读取下载记录…")}</p>}
        {!loading && !tasks.length && !listError && <Empty icon={<IDownload size={24} />} title={tr("还没有下载")} sub={tr("在视频播放页点下载按钮添加")} />}
        <div aria-label={tr("下载任务列表")} className="space-y-2">
          {tasks.slice((currentPage - 1) * 20, currentPage * 20).map(task => {
            const running = RUNNING.includes(task.status);
            const resumable = ["paused", "interrupted", "failed"].includes(task.status);
            const disabled = busy.includes(task.id) || ["pausing", "cancelling"].includes(task.status);
            const fraction = task.total ? task.bytes / task.total : task.total_parts ? task.parts / task.total_parts : 0;
            const shown = task.status === "completed" ? 1 : Math.min(0.99, Math.max(0, fraction));
            const known = task.status === "completed" || !!task.total || !!task.total_parts;
            const t = tone(task.status);
            const confirming = confirmCancel === task.id;
            return <Surface key={task.id} className="p-3 min-w-0" aria-label={tr("任务 {0}", task.title)}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0"><p className="text-[14px] font-medium text-on break-words line-clamp-2">{task.title}</p>
                  <p className="text-[12px] text-mut mt-1">{tr("第 {0} 集", task.ep)} · {task.source === "hevc" ? "HEVC" : tr("主源")}{task.height ? ` · ${task.height}p` : ""}</p>
                </div>
                <span className={`shrink-0 inline-flex items-center gap-1.5 h-6 px-2.5 rounded-(--r-ctl) bg-s3 text-[12px] font-medium ${toneText[t]}`}>
                  <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full ${toneFill[t]}`} />{labels[task.status] ? tr(labels[task.status]) : tr("状态待更新")}
                </span>
              </div>
              <div className="mt-3 flex items-center gap-3">
                <div role="progressbar" aria-label={tr("{0} 下载进度", task.title)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(shown * 100)}
                  className="flex-1 h-1.5 rounded-full bg-s3 overflow-hidden">
                  <div className={`h-full rounded-full ${toneFill[t]} transition-[width] duration-300 motion-reduce:transition-none`} style={{ width: `${shown * 100}%` }} />
                </div>
                {known && <span className="shrink-0 w-10 text-right text-[12px] tabular-nums text-on">{Math.round(shown * 100)}%</span>}
              </div>
              <p className="text-[12px] text-mut mt-1 tabular-nums">{formatBytes(task.bytes)}{task.total ? ` / ${formatBytes(task.total)}` : task.total_parts ? ` · ${tr("{0}/{1} 个资源", task.parts, task.total_parts)}` : ""}</p>
              {task.error && <p className="text-[12px] text-danger mt-1 break-words">{tr(task.error)}</p>}
              {task.status === "completed" && <p className="text-[12px] text-mut mt-1 truncate" title={task.destination}>{fileName(task.destination)}</p>}
              <div className="flex flex-wrap items-center gap-1 mt-2 -ml-1">
                {resumable && <Button disabled={disabled} className={`${primaryAction} ml-1`} aria-label={tr("继续 {0}", task.title)} onClick={() => void act(task, "resume")}>{tr("继续")}</Button>}
                {task.status === "completed" && <Button disabled={disabled} className={`${primaryAction} ml-1`} aria-label={tr("打开位置 {0}", task.title)} onClick={() => void act(task, "reveal")}>{tr("打开位置")}</Button>}
                {running && <Button disabled={disabled} className={quietAction} aria-label={tr("暂停 {0}", task.title)} onClick={() => void act(task, "pause")}>{tr("暂停")}</Button>}
                {(running || resumable) && <Button disabled={disabled} className={`${quietAction} ${confirming ? "!text-danger font-semibold" : ""}`}
                  aria-label={confirming ? tr("确认取消 {0}", task.title) : tr("取消 {0}", task.title)} onClick={() => cancel(task)}>{confirming ? tr("确认取消") : tr("取消")}</Button>}
                {["completed", "cancelled"].includes(task.status) && <Button disabled={disabled} className={quietAction} aria-label={tr("移除记录 {0}", task.title)} onClick={() => void act(task, "remove")}>{tr("移除记录")}</Button>}
                {confirming && <span role="status" className="text-[12px] text-mut">{tr("已下载的部分会被删除")}</span>}
              </div>
            </Surface>;
          })}
        </div>
      </div>
      {tasks.length > 20 && <nav aria-label={tr("下载列表分页")} className="flex justify-between items-center gap-2 pt-3 text-[12px] text-mut shrink-0">
        <Button className={pageAction} disabled={currentPage <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>{tr("上一页")}</Button>
        <span className="tabular-nums">{tr("{0} / {1} 页 · {2} 条", currentPage, pages, tasks.length)}</span>
        <Button className={pageAction} disabled={currentPage >= pages} onClick={() => setPage(p => Math.min(pages, p + 1))}>{tr("下一页")}</Button>
      </nav>}
    </div>
  </Modal>;
}
