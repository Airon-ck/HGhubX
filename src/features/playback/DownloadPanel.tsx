import { useCallback, useEffect, useRef, useState } from "react";
import { downloadApi, type DownloadTask } from "../../shared/api/downloads";
import { formatUserError } from "../../shared/api/errorFormat";
import { Button, Input, SegmentedControl, Surface } from "../../shared/ui/ios/controls";
import { Empty, Modal } from "../../shared/ui/ui";
import { IClose, IDownload } from "../../shared/ui/icons";
import { N_, tr, useLocale, type MessageKey } from "../../shared/i18n";

export type DownloadContext = {
  sourceId: string; videoId: number; ep: number; title: string; source: "main" | "hevc";
  levels: { id: string; height?: number; qualityId?: string; label: string }[];
  selectedId?: string;
  hasHevc: boolean;
};
const labels: Record<string, MessageKey> = {
  queued: N_("download.queued"), preparing: N_("download.preparing"), downloading: N_("download.downloading"), merging: N_("download.merging"),
  pausing: N_("download.pausing"), cancelling: N_("download.cancelling"), paused: N_("download.paused"), interrupted: N_("download.interrupted"),
  completed: N_("download.completed"), cancelled: N_("download.cancelled"), failed: N_("download.failed"),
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
const errorMessage = (err: unknown) =>
  (typeof err === "string" ? err : err instanceof Error ? err.message : "").trim() || N_("download.actionFailed");
const primaryAction = "h-9 px-4 rounded-(--r-ctl) bg-primary text-on-primary text-[13px] font-semibold pressable disabled:opacity-50";
const quietAction = "h-9 px-3 rounded-(--r-ctl) text-[13px] text-mut pressable disabled:opacity-50";
const pageAction = "h-9 px-3 rounded-(--r-ctl) bg-s3 text-[12px] text-on pressable disabled:opacity-50";
/** 有任务在跑时跟紧进度，否则放慢，避免面板打开时空转。 */
const ACTIVE_POLL = 1200;
const IDLE_POLL = 5000;
const CANCEL_CONFIRM_MS = 3000;

export default function DownloadPanel({ onClose, context }: { onClose: () => void; context?: DownloadContext }) {
  useLocale();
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
  const [quality, setQuality] = useState(context?.selectedId ?? "");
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
      if (mounted.current && request === sequence.current) setListError(errorMessage(e));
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
    catch (e) { if (mounted.current) setActionError(errorMessage(e)); }
    finally { actions.current.delete(task.id); if (mounted.current) setBusy([...actions.current]); }
  };
  /** 取消会丢掉已下载的部分，所以第一次点击只进入确认态。 */
  const cancel = (task: DownloadTask) => {
    if (confirmCancel !== task.id) { setConfirmCancel(task.id); return; }
    setConfirmCancel(null); void act(task, "cancel");
  };
  const add = async () => {
    if (!context || submitting.current || joined) return;
    if (!Number.isInteger(episode) || episode < 1 || episode > 100000) { setActionError(N_("download.invalidEpisode")); return; }
    submitting.current = true; setSaving(true); setActionError("");
    try {
      const selected = levels.find(level => level.id === quality);
      const task = await downloadApi.add({
        videoId: context.videoId, ep: episode, title: context.title, source,
        height: selected?.height ?? null, qualityId: selected?.qualityId ?? null,
        expectedSourceId: context.sourceId,
      });
      if (mounted.current && task) { setJoined(true); setPage(1); await refresh(); }
    } catch (e) { if (mounted.current) setActionError(errorMessage(e)); }
    finally { submitting.current = false; if (mounted.current) setSaving(false); }
  };
  const levels = context?.source === source && context.ep === episode ? context.levels : [];
  const chooseSource = (next: "main" | "hevc") => { if (saving || next === source) return; setSource(next); setQuality(""); setJoined(false); };

  return <Modal open onClose={onClose} width={720} label={tr("download.manage")}>
    <div className="p-4 flex flex-col max-h-[82dvh] min-w-0" onPointerDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}>
      <div className="flex items-center justify-between gap-3 mb-3 shrink-0">
        <div><h2 className="text-[18px] font-bold text-on">{tr("download.manage")}</h2><p className="text-[12px] text-mut mt-1">{tr("download.description")}</p></div>
        <Button aria-label={tr("download.closeManager")} onClick={onClose} className="ios-icon-button"><IClose size={20} /></Button>
      </div>
      <div className="overflow-y-auto min-h-0 space-y-3">
        {context && <Surface className="p-4 space-y-4">
          <p className="text-[15px] font-semibold text-on break-words line-clamp-2">{context.title}</p>
          <div className="grid grid-cols-[minmax(0,7rem)_minmax(0,1fr)] gap-3 items-end">
            <label className="ios-field"><span>{tr("download.episode")}</span>
              <Input aria-label={tr("download.episode")} type="number" inputMode="numeric" min={1} max={100000} value={episode || ""} disabled={saving}
                className="tabular-nums" onChange={e => { setEpisode(Number(e.target.value)); setQuality(""); setJoined(false); }} />
            </label>
            <label className="ios-field"><span>{tr("player.quality")}</span>
              <select aria-label={tr("download.quality")} disabled={saving} value={quality} className="ios-input w-full bg-s1 disabled:opacity-60"
                onChange={e => { setQuality(e.target.value); setJoined(false); }}>
                <option value="">{tr("download.originalQuality")}</option>{levels.map(level => <option key={level.id} value={level.id}>{level.label}</option>)}
              </select>
            </label>
          </div>
          {context.hasHevc && <div className="ios-field"><span>{tr("download.encoding")}</span>
            <SegmentedControl aria-label={tr("download.encodingSource")} activeIndex={source === "hevc" ? 1 : 0}>
              <Button aria-pressed={source === "main"} disabled={saving} onClick={() => chooseSource("main")}>{tr("download.mainStream")}</Button>
              <Button aria-pressed={source === "hevc"} disabled={saving} onClick={() => chooseSource("hevc")}>{tr("download.hevcEncoding")}</Button>
            </SegmentedControl>
          </div>}
          <div className="flex flex-wrap items-center gap-3">
            <Button onClick={() => void add()} disabled={saving || joined} className="h-11 px-5 rounded-(--r-ctl) bg-primary text-on-primary text-[14px] font-semibold pressable disabled:opacity-50">
              <span className="inline-flex items-center gap-2"><IDownload size={17} strokeWidth={1.8} />{saving ? tr("download.choosingLocation") : joined ? tr("download.added") : tr("download.chooseLocation")}</span>
            </Button>
            {joined && <p role="status" className="text-[12px] text-mut">{tr("download.progressBelow")}</p>}
          </div>
        </Surface>}
        {listError && <Surface role="alert" className="p-3 text-[13px]">
          <p className="text-danger">{formatUserError(listError)}</p>
          <Button className={`${pageAction} mt-2`} onClick={() => { setActionError(""); void refresh(); }}>{tr("download.retryReading")}</Button>
        </Surface>}
        {actionError && <Surface role="alert" className="p-3 text-[13px] flex items-start justify-between gap-3">
          <p className="text-danger min-w-0 break-words">{formatUserError(actionError)}</p>
          <Button className={`${quietAction} shrink-0 -my-1`} onClick={() => setActionError("")}>{tr("download.dismissNotice")}</Button>
        </Surface>}
        {loading && <p role="status" className="py-6 text-center text-[13px] text-mut">{tr("download.reading")}</p>}
        {!loading && !tasks.length && !listError && <Empty icon={<IDownload size={24} />} title={tr("download.empty")} sub={tr("download.emptyDescription")} />}
        <div aria-label={tr("download.taskList")} className="space-y-2">
          {tasks.slice((currentPage - 1) * 20, currentPage * 20).map(task => {
            const running = RUNNING.includes(task.status);
            const resumable = ["paused", "interrupted", "failed"].includes(task.status);
            const disabled = busy.includes(task.id) || ["pausing", "cancelling"].includes(task.status);
            const fraction = task.total ? task.bytes / task.total : task.total_parts ? task.parts / task.total_parts : 0;
            const shown = task.status === "completed" ? 1 : Math.min(0.99, Math.max(0, fraction));
            const known = task.status === "completed" || !!task.total || !!task.total_parts;
            const t = tone(task.status);
            const confirming = confirmCancel === task.id;
            return <Surface key={task.id} className="p-3 min-w-0" aria-label={tr("download.task", task.title)}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0"><p className="text-[14px] font-medium text-on break-words line-clamp-2">{task.title}</p>
                  <p className="text-[12px] text-mut mt-1">{tr("download.episodeNumber", task.ep)} · {task.source === "hevc" ? "HEVC" : tr("download.mainStream")}{task.height ? ` · ${task.height}p` : ""}</p>
                </div>
                <span className={`shrink-0 inline-flex items-center gap-1.5 h-6 px-2.5 rounded-(--r-ctl) bg-s3 text-[12px] font-medium ${toneText[t]}`}>
                  <span aria-hidden="true" className={`w-1.5 h-1.5 rounded-full ${toneFill[t]}`} />{labels[task.status] ? tr(labels[task.status]) : tr("download.pending")}
                </span>
              </div>
              <div className="mt-3 flex items-center gap-3">
                <div role="progressbar" aria-label={tr("download.taskProgress", task.title)} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(shown * 100)}
                  className="flex-1 h-1.5 rounded-full bg-s3 overflow-hidden">
                  <div className={`h-full rounded-full ${toneFill[t]} transition-[width] duration-300 motion-reduce:transition-none`} style={{ width: `${shown * 100}%` }} />
                </div>
                {known && <span className="shrink-0 w-10 text-right text-[12px] tabular-nums text-on">{Math.round(shown * 100)}%</span>}
              </div>
              <p className="text-[12px] text-mut mt-1 tabular-nums">{formatBytes(task.bytes)}{task.total ? ` / ${formatBytes(task.total)}` : task.total_parts ? ` · ${tr("download.fragments", task.parts, task.total_parts)}` : ""}</p>
              {task.error && <p className="text-[12px] text-danger mt-1 break-words">{formatUserError(task.error)}</p>}
              {task.status === "completed" && <p className="text-[12px] text-mut mt-1 truncate" title={task.destination}>{fileName(task.destination)}</p>}
              <div className="flex flex-wrap items-center gap-1 mt-2 -ml-1">
                {resumable && <Button disabled={disabled} className={`${primaryAction} ml-1`} aria-label={tr("download.resumeTask", task.title)} onClick={() => void act(task, "resume")}>{tr("download.resume")}</Button>}
                {task.status === "completed" && <Button disabled={disabled} className={`${primaryAction} ml-1`} aria-label={tr("download.revealTask", task.title)} onClick={() => void act(task, "reveal")}>{tr("download.reveal")}</Button>}
                {running && <Button disabled={disabled} className={quietAction} aria-label={tr("download.pauseTask", task.title)} onClick={() => void act(task, "pause")}>{tr("common.pause")}</Button>}
                {(running || resumable) && <Button disabled={disabled} className={`${quietAction} ${confirming ? "!text-danger font-semibold" : ""}`}
                  aria-label={confirming ? tr("download.confirmCancelTask", task.title) : tr("download.cancelTask", task.title)} onClick={() => cancel(task)}>{confirming ? tr("download.confirmCancel") : tr("common.cancel")}</Button>}
                {["completed", "cancelled"].includes(task.status) && <Button disabled={disabled} className={quietAction} aria-label={tr("download.removeTask", task.title)} onClick={() => void act(task, "remove")}>{tr("download.remove")}</Button>}
                {confirming && <span role="status" className="text-[12px] text-mut">{tr("download.partialWillBeDeleted")}</span>}
              </div>
            </Surface>;
          })}
        </div>
      </div>
      {tasks.length > 20 && <nav aria-label={tr("download.pagination")} className="flex justify-between items-center gap-2 pt-3 text-[12px] text-mut shrink-0">
        <Button className={pageAction} disabled={currentPage <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>{tr("download.previousPage")}</Button>
        <span className="tabular-nums">{tr("download.pages", currentPage, pages, tasks.length)}</span>
        <Button className={pageAction} disabled={currentPage >= pages} onClick={() => setPage(p => Math.min(pages, p + 1))}>{tr("download.nextPage")}</Button>
      </nav>}
    </div>
  </Modal>;
}
