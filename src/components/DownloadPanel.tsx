import { useCallback, useEffect, useRef, useState } from "react";
import { downloadApi, type DownloadTask } from "../api";
import { Button, Input, Surface } from "./ios/controls";
import { Modal } from "./ui";
import { IClose } from "../icons";

export type DownloadContext = {
  videoId: number; ep: number; title: string; source: "main" | "hevc"; height?: number;
  levels: { height: number; label: string }[]; hasHevc: boolean;
};
const labels: Record<string, string> = {
  queued: "等待下载", preparing: "正在获取地址", downloading: "正在下载", merging: "正在合并视频",
  pausing: "正在暂停", cancelling: "正在取消", paused: "已暂停", interrupted: "上次下载已中断",
  completed: "已完成", cancelled: "已取消", failed: "下载失败",
};
const formatBytes = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB`
  : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.max(0, bytes / 1024).toFixed(0)} KB`;
const errorText = (e: unknown) => e instanceof Error ? e.message : "下载操作失败，请重试";
const validHeight = (value: number | undefined): value is number => Number.isInteger(value) && value! > 0 && value! <= 16384;
const actionClass = "h-9 px-3 rounded-(--r-ctl) bg-s3 text-[12px] text-on pressable disabled:opacity-50";

export default function DownloadPanel({ onClose, context }: { onClose: () => void; context?: DownloadContext }) {
  const [tasks, setTasks] = useState<DownloadTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [actionError, setActionError] = useState("");
  const [busy, setBusy] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [joined, setJoined] = useState(false);
  const [page, setPage] = useState(1);
  const [episode, setEpisode] = useState(context?.ep ?? 1);
  const [source, setSource] = useState<"main" | "hevc">(context?.source ?? "main");
  const [height, setHeight] = useState(() => validHeight(context?.height) && context?.levels.some(level => level.height === context.height)
    ? String(context.height) : "");
  const mounted = useRef(false);
  const sequence = useRef(0);
  const actions = useRef(new Set<string>());
  const submitting = useRef(false);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const next = await downloadApi.list();
      if (mounted.current && request === sequence.current) { setTasks(next); setListError(""); }
    } catch (e) {
      if (mounted.current && request === sequence.current) setListError(errorText(e));
    } finally {
      if (mounted.current && request === sequence.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    const timer = window.setInterval(() => { void refresh(); }, 1200);
    return () => { mounted.current = false; sequence.current++; window.clearInterval(timer); };
  }, [refresh]);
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
  const add = async () => {
    if (!context || submitting.current || joined) return;
    if (!Number.isInteger(episode) || episode < 1 || episode > 100000) { setActionError("请输入有效的剧集编号"); return; }
    submitting.current = true; setSaving(true); setActionError("");
    try {
      const selectedHeight = height ? Number(height) : undefined;
      const requestedHeight = validHeight(selectedHeight) && levels.some(level => level.height === selectedHeight) ? selectedHeight : null;
      const task = await downloadApi.add({ videoId: context.videoId, ep: episode, title: context.title, source, height: requestedHeight });
      if (mounted.current && task) { setJoined(true); setPage(1); await refresh(); }
    } catch (e) { if (mounted.current) setActionError(errorText(e)); }
    finally { submitting.current = false; if (mounted.current) setSaving(false); }
  };
  const levels = context?.source === source ? context.levels.filter((level, i, all) => validHeight(level.height) && all.findIndex(v => v.height === level.height) === i) : [];

  return <Modal open onClose={onClose} width={720} label="下载管理">
    <div className="p-4 flex flex-col max-h-[82dvh] min-w-0" onPointerDown={e => e.stopPropagation()} onWheel={e => e.stopPropagation()}>
      <div className="flex items-center justify-between gap-3 mb-3 shrink-0">
        <div><h2 className="text-[18px] font-bold text-on">下载管理</h2><p className="text-[12px] text-mut mt-1">保存到本机，暂停后可手动继续</p></div>
        <Button aria-label="关闭下载管理" onClick={onClose} className="ios-icon-button"><IClose size={20} /></Button>
      </div>
      <div className="overflow-y-auto min-h-0 space-y-3">
        {context && <Surface className="p-3 space-y-3">
          <p className="text-[14px] text-on break-words">{context.title}</p>
          <div className="flex flex-wrap gap-3 items-end">
            <label className="text-[12px] text-mut">剧集
              <Input aria-label="剧集" type="number" min={1} max={100000} value={episode || ""} disabled={saving}
                className="block mt-1 w-24 bg-s3 rounded-md p-2 text-on" onChange={e => { setEpisode(Number(e.target.value)); setJoined(false); }} />
            </label>
            <label className="text-[12px] text-mut">编码源
              <select aria-label="下载编码源" disabled={saving} value={source} className="block mt-1 bg-s3 rounded-md p-2 text-on" onChange={e => { setSource(e.target.value as "main" | "hevc"); setHeight(""); setJoined(false); }}>
                <option value="main">主源</option>{context.hasHevc && <option value="hevc">HEVC 编码</option>}
              </select>
            </label>
            <label className="text-[12px] text-mut min-w-0 flex-1">清晰度
              <select aria-label="下载清晰度" disabled={saving} value={height} className="block mt-1 w-full bg-s3 rounded-md p-2 text-on" onChange={e => { setHeight(e.target.value); setJoined(false); }}>
                <option value="">原始 / 最高可用画质</option>{levels.map(level => <option key={level.height} value={level.height}>{level.label}</option>)}
              </select>
            </label>
          </div>
          <Button onClick={() => void add()} disabled={saving || joined} className="h-10 px-4 rounded-(--r-ctl) bg-primary text-on-primary text-[13px] disabled:opacity-50">
            {saving ? "等待选择保存位置…" : joined ? "已加入下载" : "选择位置并下载"}
          </Button>
        </Surface>}
        {(listError || actionError) && <Surface role="alert" className="p-3 text-[13px] text-danger">
          <p>{actionError || listError}</p><Button className={`${actionClass} mt-2`} onClick={() => { setActionError(""); void refresh(); }}>重试读取</Button>
        </Surface>}
        {loading && <p role="status" className="py-6 text-center text-[13px] text-mut">正在读取下载记录…</p>}
        {!loading && !tasks.length && !listError && <p className="py-8 text-center text-[13px] text-mut">暂无下载，可在视频播放页添加</p>}
        <div aria-label="下载任务列表" className="space-y-2">
          {tasks.slice((currentPage - 1) * 20, currentPage * 20).map(task => {
            const running = ["queued", "preparing", "downloading", "merging"].includes(task.status);
            const resumable = ["paused", "interrupted", "failed"].includes(task.status);
            const disabled = busy.includes(task.id) || ["pausing", "cancelling"].includes(task.status);
            const fraction = task.total ? task.bytes / task.total : task.total_parts ? task.parts / task.total_parts : 0;
            return <Surface key={task.id} className="p-3 min-w-0" aria-label={`任务 ${task.title}`}>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0"><p className="text-[14px] text-on break-words">{task.title}</p>
                  <p className="text-[12px] text-mut mt-1">第 {task.ep} 集 · {task.source === "hevc" ? "HEVC" : "主源"}{task.height ? ` · ${task.height}p` : ""}</p>
                </div><span className="shrink-0 text-[12px] text-mut">{labels[task.status] || "状态待更新"}</span>
              </div>
              <progress className="w-full h-1.5 mt-3 accent-primary" aria-label={`${task.title} 下载进度`} max={1} value={task.status === "completed" ? 1 : Math.min(0.99, Math.max(0, fraction))} />
              <p className="text-[12px] text-mut mt-1">{formatBytes(task.bytes)}{task.total ? ` / ${formatBytes(task.total)}` : task.total_parts ? ` · ${task.parts}/${task.total_parts} 个资源` : ""}</p>
              {task.error && <p className="text-[12px] text-danger mt-1 break-words">{task.error}</p>}
              {task.status === "completed" && <p className="text-[11px] text-mut mt-1 break-all">{task.destination}</p>}
              <div className="flex flex-wrap gap-2 mt-2">
                {running && <Button disabled={disabled} className={actionClass} aria-label={`暂停 ${task.title}`} onClick={() => void act(task, "pause")}>暂停</Button>}
                {resumable && <Button disabled={disabled} className={actionClass} aria-label={`继续 ${task.title}`} onClick={() => void act(task, "resume")}>继续</Button>}
                {(running || resumable) && <Button disabled={disabled} className={actionClass} aria-label={`取消 ${task.title}`} onClick={() => void act(task, "cancel")}>取消</Button>}
                {task.status === "completed" && <Button disabled={disabled} className={actionClass} aria-label={`打开位置 ${task.title}`} onClick={() => void act(task, "reveal")}>打开位置</Button>}
                {["completed", "cancelled"].includes(task.status) && <Button disabled={disabled} className={actionClass} aria-label={`移除记录 ${task.title}`} onClick={() => void act(task, "remove")}>移除记录</Button>}
              </div>
            </Surface>;
          })}
        </div>
      </div>
      {tasks.length > 20 && <nav aria-label="下载列表分页" className="flex justify-between items-center gap-2 pt-3 text-[12px] text-mut shrink-0">
        <Button className={actionClass} disabled={currentPage <= 1} onClick={() => setPage(p => Math.max(1, p - 1))}>上一页</Button>
        <span>{currentPage} / {pages} 页 · {tasks.length} 条</span>
        <Button className={actionClass} disabled={currentPage >= pages} onClick={() => setPage(p => Math.min(pages, p + 1))}>下一页</Button>
      </nav>}
    </div>
  </Modal>;
}
