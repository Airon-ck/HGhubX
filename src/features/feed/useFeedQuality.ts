import { useRef, useState, type RefObject } from "react";
import type { PlaybackQuality, VideoHandle } from "../playback/VideoSurface";

export function useFeedQuality(
  key: string, videoRef: RefObject<VideoHandle | null>,
  { mainUrl, hevcUrl, playUrl, preferHevc, setPreferHevc, allowed }: {
    mainUrl: string;
    hevcUrl: string;
    playUrl: string;
    preferHevc: boolean;
    setPreferHevc: (enabled: boolean) => void;
    allowed: boolean;
  },
) {
  const [state, setState] = useState<{ key: string; quality: PlaybackQuality } | null>(null);
  const current = useRef({ key, allowed });
  current.current = { key, allowed };
  const updateQuality = (quality: PlaybackQuality, measuredKey: string) => {
    if (current.current.allowed && measuredKey === current.current.key) {
      setState({ key: measuredKey, quality });
    }
  };
  const setCodecPreference = (enabled: boolean) => {
    const next = enabled && hevcUrl ? hevcUrl : mainUrl;
    if (next && next !== playUrl) {
      videoRef.current?.prepareQualitySource(next);
      setState(null);
    }
    setPreferHevc(enabled);
  };
  const codecQuality: "HD" | "SD" | null = !playUrl ? null : preferHevc && hevcUrl === playUrl ? "HD" : "SD";
  return { quality: state?.key === key ? state.quality : null, codecQuality, setCodecPreference, updateQuality };
}
