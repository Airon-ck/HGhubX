import { invoke, isTauri } from "@tauri-apps/api/core";
import { isMacos } from "./api";
import { tr } from "../i18n";

export type DownloadTask = {
  id: string;
  video_id: number;
  ep: number;
  title: string;
  source: "main" | "hevc";
  height: number | null;
  destination: string;
  status: string;
  bytes: number;
  total: number | null;
  parts: number;
  total_parts: number | null;
  error: string | null;
};

export const supportsVideoDownloads = () => isMacos && isTauri();

export const downloadApi = {
  list: () => invoke<DownloadTask[]>("download_list"),
  add: (args: { videoId: number; ep: number; title: string; source: "main" | "hevc"; height: number | null; qualityId: string | null; expectedSourceId: string }) =>
    invoke<DownloadTask | null>("download_add", { ...args, episodeLabel: tr("feed.ep3", args.ep) }),
  action: (id: string, action: "pause" | "resume" | "cancel" | "remove" | "reveal") =>
    invoke<void>("download_action", { id, action }),
};
