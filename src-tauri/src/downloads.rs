//! macOS 单集下载。任务独立存储，媒体地址和凭据只在运行时使用。
use crate::i18n_err;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicU8, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{Manager, State};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const QUALITY_UNAVAILABLE: &str = "error.downloadQualityUnavailable";
const MAX_BYTES: u64 = 20 * 1024 * 1024 * 1024;
const MAX_PART: u64 = 64 * 1024 * 1024;
static NEXT: AtomicU64 = AtomicU64::new(0);
static SAVE_DIALOG_OPEN: AtomicBool = AtomicBool::new(false);
const STOP_PAUSE: u8 = 1;
const STOP_CANCEL: u8 = 2;
const STOP_SCOPE_CHANGED: u8 = 3;

struct SaveDialog;
impl Drop for SaveDialog {
    fn drop(&mut self) {
        SAVE_DIALOG_OPEN.store(false, Ordering::Release);
    }
}
#[derive(Clone, Serialize, Deserialize, Debug)]
pub struct Task {
    pub id: String,
    pub video_id: i64,
    pub ep: u32,
    pub title: String,
    pub source: String,
    pub height: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality_id: Option<String>,
    pub destination: PathBuf,
    pub status: String,
    pub bytes: u64,
    pub total: Option<u64>,
    pub parts: usize,
    pub total_parts: usize,
    pub error: Option<String>,
    source_id: String,
    origin: String,
    owner: String,
}
struct Inner {
    root: PathBuf,
    tasks: Mutex<Vec<Task>>,
    controls: Mutex<HashMap<String, Arc<AtomicU8>>>,
    busy: AtomicBool,
    load_error: Option<String>,
}
#[derive(Clone)]
pub struct Downloads(Arc<Inner>);
fn io_error(_: std::io::Error) -> String {
    i18n_err::key("error.downloadFileWrite")
}
fn private_dir(path: &Path) -> Result<(), String> {
    std::fs::create_dir_all(path).map_err(io_error)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).map_err(io_error)?;
    }
    Ok(())
}
fn atomic_json(path: &Path, value: &impl Serialize) -> Result<(), String> {
    let temp = path.with_extension("json.tmp");
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(&temp).map_err(io_error)?;
    use std::io::Write;
    f.write_all(
        &serde_json::to_vec(value).map_err(|_| i18n_err::key("error.downloadRecordsEncode"))?,
    )
    .map_err(io_error)?;
    f.sync_all().map_err(io_error)?;
    std::fs::rename(temp, path).map_err(io_error)
}
impl Downloads {
    pub fn load(root: PathBuf) -> Result<Self, String> {
        let file = root.join("tasks.json");
        if file.exists() && std::fs::metadata(&file).map_err(io_error)?.len() > 4 * 1024 * 1024 {
            return Err(i18n_err::key("error.downloadRecordsTooLarge"));
        }
        let mut tasks: Vec<Task> = if file.exists() {
            serde_json::from_slice(&std::fs::read(&file).map_err(io_error)?)
                .map_err(|_| i18n_err::key("error.downloadRecordsCorrupt"))?
        } else {
            vec![]
        };
        if tasks.len() > 500
            || tasks.iter().any(|t| {
                t.id.is_empty()
                    || t.id.len() > 80
                    || !t.id.chars().all(|c| c.is_ascii_digit() || c == '-')
            })
        {
            return Err(i18n_err::key("error.downloadRecordsInvalid"));
        }
        for task in &mut tasks {
            if live(&task.status) || task.status == "queued" {
                task.status = "interrupted".into();
                task.error = Some(i18n_err::key("error.downloadInterrupted"));
            }
        }
        Ok(Self(Arc::new(Inner {
            root,
            tasks: Mutex::new(tasks),
            controls: Mutex::new(HashMap::new()),
            busy: AtomicBool::new(false),
            load_error: None,
        })))
    }
    pub fn unavailable(root: PathBuf, error: String) -> Self {
        Self(Arc::new(Inner {
            root,
            tasks: Mutex::new(vec![]),
            controls: Mutex::new(HashMap::new()),
            busy: AtomicBool::new(false),
            load_error: Some(error),
        }))
    }
    fn list(&self) -> Vec<Task> {
        self.0.tasks.lock().unwrap().clone()
    }
    fn save(&self, tasks: &[Task]) -> Result<(), String> {
        if let Some(error) = &self.0.load_error {
            return Err(error.clone());
        }
        private_dir(&self.0.root)?;
        atomic_json(&self.0.root.join("tasks.json"), &tasks)
    }
    fn update(&self, id: &str, edit: impl FnOnce(&mut Task)) -> Result<(), String> {
        self.update_checked(id, |task| {
            edit(task);
            Ok(())
        })
    }
    fn update_checked(
        &self,
        id: &str,
        edit: impl FnOnce(&mut Task) -> Result<(), String>,
    ) -> Result<(), String> {
        let mut tasks = self.0.tasks.lock().unwrap();
        let before = tasks.clone();
        let task = tasks
            .iter_mut()
            .find(|t| t.id == id)
            .ok_or_else(|| i18n_err::key("error.downloadTaskMissing"))?;
        if let Err(e) = edit(task) {
            *tasks = before;
            return Err(e);
        }
        if let Err(e) = self.save(&tasks) {
            *tasks = before;
            return Err(e);
        }
        Ok(())
    }
    fn add(&self, task: Task) -> Result<Task, String> {
        let mut tasks = self.0.tasks.lock().unwrap();
        if tasks.len() >= 500 {
            return Err(i18n_err::key("error.downloadQueueFull"));
        }
        if tasks.iter().any(|t| {
            t.video_id == task.video_id
                && t.ep == task.ep
                && t.source == task.source
                && t.height == task.height
                && t.quality_id == task.quality_id
                && t.source_id == task.source_id
                && t.origin == task.origin
                && t.owner == task.owner
                && !matches!(t.status.as_str(), "completed" | "cancelled" | "failed")
        }) {
            return Err(i18n_err::key("error.downloadDuplicateEpisode"));
        }
        tasks.insert(0, task.clone());
        if let Err(e) = self.save(&tasks) {
            tasks.remove(0);
            return Err(e);
        }
        Ok(task)
    }
    fn finish(
        &self,
        id: &str,
        result: Result<(), String>,
        stop: &AtomicU8,
    ) -> Result<&'static str, String> {
        let mut tasks = self.0.tasks.lock().unwrap();
        let (status, error) = match (result, stop.load(Ordering::SeqCst)) {
            (Ok(()), _) => ("completed", None),
            (Err(_), STOP_CANCEL) => ("cancelled", None),
            (Err(_), STOP_PAUSE) => ("paused", None),
            (Err(error), _) => ("failed", Some(error)),
        };
        let index = tasks
            .iter()
            .position(|task| task.id == id)
            .ok_or_else(|| i18n_err::key("error.downloadTaskMissing"))?;
        tasks[index].status = status.into();
        tasks[index].error = error;
        if let Err(error) = self.save(&tasks) {
            if status != "completed" {
                tasks[index].status = "failed".into();
            }
            tasks[index].error = Some(i18n_err::fmt1("error.downloadRecordNotSaved", &error));
            return Err(error);
        }
        Ok(status)
    }
    fn control(&self, id: &str) -> Arc<AtomicU8> {
        self.0
            .controls
            .lock()
            .unwrap()
            .entry(id.into())
            .or_insert_with(|| Arc::new(AtomicU8::new(0)))
            .clone()
    }
    fn work(&self, task: &Task) -> PathBuf {
        self.0.root.join(&task.id)
    }
    fn pump(&self, app: tauri::AppHandle) {
        if self.0.busy.swap(true, Ordering::SeqCst) {
            return;
        }
        let manager = self.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                let task = {
                    let mut tasks = manager.0.tasks.lock().unwrap();
                    match tasks.iter_mut().rev().find(|t| t.status == "queued") {
                        Some(t) => {
                            t.status = "preparing".into();
                            Some(t.clone())
                        }
                        None => {
                            manager.0.busy.store(false, Ordering::SeqCst);
                            None
                        }
                    }
                };
                let Some(task) = task else { break };
                let control = manager.control(&task.id);
                let result = manager.run(&app, &task, &control).await;
                if matches!(
                    manager.finish(&task.id, result, &control),
                    Ok("completed" | "cancelled")
                ) {
                    let _ = std::fs::remove_dir_all(manager.work(&task));
                }
            }
        });
    }
    async fn run(
        &self,
        app: &tauri::AppHandle,
        task: &Task,
        stop: &AtomicU8,
    ) -> Result<(), String> {
        let scope = DownloadScope::capture(app);
        scope.matches_task(task)?;
        let transfer = self.transfer(app, task, &scope, stop);
        tokio::pin!(transfer);
        let mut guard = tokio::time::interval(Duration::from_millis(250));
        loop {
            tokio::select! {
                result = &mut transfer => return result,
                _ = guard.tick() => {
                    if scope.ensure_current(app).is_err()
                        && stop.compare_exchange(0, STOP_SCOPE_CHANGED, Ordering::SeqCst, Ordering::SeqCst).is_ok()
                    {
                        // 让传输走正常停止路径，确保文件写入、FFmpeg 进程和临时文件都能收尾。
                        return transfer.await.map_err(|_| i18n_err::key(SCOPE_CHANGED));
                    }
                }
            }
        }
    }

    async fn transfer(
        &self,
        app: &tauri::AppHandle,
        task: &Task,
        scope: &DownloadScope,
        stop: &AtomicU8,
    ) -> Result<(), String> {
        scope.ensure_current(app)?;
        check_stop(stop)?;
        let info = crate::api::api_play(app.state(), task.video_id, task.ep, Some(false))
            .await
            .map_err(|_| i18n_err::key("error.downloadPlaybackUrlUnavailable"))?;
        scope.ensure_current(app)?;
        check_stop(stop)?;
        let url = match task.quality_id.as_deref() {
            Some(id) => select_quality_url(&info, id, task.height)?,
            None => select_url(&info, &task.source)?,
        };
        let work = self.work(task);
        private_dir(&work)?;
        self.update_checked(&task.id, |t| {
            check_stop(stop)?;
            t.status = "downloading".into();
            t.error = None;
            t.parts = 0;
            t.total_parts = 0;
            Ok(())
        })?;
        let probe = download_response(&url, &task.origin, None, None).await?;
        if !probe.status().is_success() {
            return Err(i18n_err::fmt1(
                "error.downloadServerHttp",
                probe.status().as_u16(),
            ));
        }
        scope.ensure_current(app)?;
        check_stop(stop)?;
        let mp4 = probe
            .headers()
            .get("Content-Type")
            .and_then(|v| v.to_str().ok())
            .is_some_and(|v| v.starts_with("video/mp4"))
            || url::Url::parse(&url)
                .ok()
                .is_some_and(|u| u.path().to_lowercase().ends_with(".mp4"));
        drop(probe);
        if mp4 {
            if task.height.is_some() && task.quality_id.is_none() {
                return Err(i18n_err::key(QUALITY_UNAVAILABLE));
            }
            self.fetch(
                task,
                &url,
                None,
                &work.join("video.mp4"),
                MAX_BYTES,
                true,
                stop,
            )
            .await?;
            scope.ensure_current(app)?;
            check_stop(stop)?;
            validate_mp4(&work.join("video.mp4"))?;
            publish_file(&work.join("video.mp4"), &task.destination, stop).await?;
        } else {
            let tracks = self.plan(&url, task).await?;
            let count = tracks.iter().map(|p| p.assets.len()).sum();
            self.update(&task.id, |t| {
                t.total_parts = count;
                t.total = None;
                t.bytes = 0;
            })?;
            for plan in tracks.iter() {
                for asset in &plan.assets {
                    scope.ensure_current(app)?;
                    check_stop(stop)?;
                    self.fetch(
                        task,
                        &asset.url,
                        asset.range,
                        &work.join(&asset.name),
                        if asset.key { 16 } else { MAX_PART },
                        false,
                        stop,
                    )
                    .await?;
                    if asset.key
                        && std::fs::metadata(work.join(&asset.name))
                            .map_err(io_error)?
                            .len()
                            != 16
                    {
                        return Err(i18n_err::key("error.downloadHlsKeyLength"));
                    }
                    self.update(&task.id, |t| t.parts += 1)?;
                }
                std::fs::write(work.join(&plan.name), &plan.body).map_err(io_error)?;
            }
            check_stop(stop)?;
            self.update_checked(&task.id, |t| {
                check_stop(stop)?;
                t.status = "merging".into();
                Ok(())
            })?;
            self.merge(app, task, &tracks, scope, stop).await?;
        }
        Ok(())
    }
    async fn plan(&self, raw: &str, task: &Task) -> Result<Vec<Plan>, String> {
        let (base, bytes) = manifest(raw, &task.origin).await?;
        let parsed = m3u8_rs::parse_playlist_res(&bytes)
            .map_err(|_| i18n_err::key("error.downloadHlsParse"))?;
        let mut urls = vec![];
        match parsed {
            m3u8_rs::Playlist::MediaPlaylist(p) => {
                if task.height.is_some() && task.quality_id.is_none() {
                    return Err(i18n_err::key(QUALITY_UNAVAILABLE));
                }
                return Ok(vec![localize(p, &base, "video")?]);
            }
            m3u8_rs::Playlist::MasterPlaylist(p) => {
                if !p.session_key.is_empty() {
                    return Err(i18n_err::key("error.downloadHlsSessionKeys"));
                }
                let variant = p
                    .variants
                    .iter()
                    .filter(|v| {
                        !v.is_i_frame
                            && task.height.map_or(true, |h| {
                                v.resolution.as_ref().is_some_and(|r| r.height == h)
                            })
                    })
                    .max_by_key(|v| (v.resolution.as_ref().map_or(0, |r| r.height), v.bandwidth))
                    .ok_or_else(|| i18n_err::key(QUALITY_UNAVAILABLE))?;
                urls.push((join_url(&base, &variant.uri)?, "video"));
                if let Some(group) = &variant.audio {
                    let audio = p
                        .alternatives
                        .iter()
                        .filter(|a| {
                            a.media_type == m3u8_rs::AlternativeMediaType::Audio
                                && &a.group_id == group
                        })
                        .max_by_key(|a| (a.default, a.autoselect));
                    if audio.is_none() {
                        return Err(i18n_err::key("error.downloadHlsMissingAudio"));
                    }
                    if let Some(uri) = audio.and_then(|a| a.uri.as_ref()) {
                        urls.push((join_url(&base, uri)?, "audio"));
                    }
                }
                if variant.video.is_some() {
                    return Err(i18n_err::key("error.downloadHlsExternalVideo"));
                }
            }
        }
        let mut plans = vec![];
        for (url, stem) in urls {
            let (base, bytes) = manifest(&url, &task.origin).await?;
            let p = m3u8_rs::parse_media_playlist_res(&bytes)
                .map_err(|_| i18n_err::key("error.downloadHlsNested"))?;
            plans.push(localize(p, &base, stem)?);
        }
        Ok(plans)
    }
    async fn fetch(
        &self,
        task: &Task,
        url: &str,
        range: Option<(u64, Option<u64>)>,
        path: &Path,
        cap: u64,
        resume: bool,
        stop: &AtomicU8,
    ) -> Result<(), String> {
        let mut last = i18n_err::key("download.failed");
        for attempt in 0..3 {
            check_stop(stop)?;
            match self
                .fetch_once(task, url, range, path, cap, resume, stop)
                .await
            {
                Ok(()) => return Ok(()),
                Err(e) => {
                    check_stop(stop)?;
                    last = e;
                }
            }
            if attempt < 2 {
                tokio::time::sleep(Duration::from_millis(250 * (attempt + 1))).await;
            }
        }
        Err(last)
    }
    async fn fetch_once(
        &self,
        task: &Task,
        url: &str,
        range: Option<(u64, Option<u64>)>,
        path: &Path,
        cap: u64,
        resume: bool,
        stop: &AtomicU8,
    ) -> Result<(), String> {
        let metadata = path.with_extension("meta.json");
        let prior: Value = std::fs::read(&metadata)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(Value::Null);
        let size = if resume {
            std::fs::metadata(path).map(|m| m.len()).unwrap_or(0)
        } else {
            0
        };
        let validator = prior["etag"]
            .as_str()
            .filter(|s| !s.starts_with("W/"))
            .or_else(|| prior["modified"].as_str());
        let identity = crate::playback_log::resource_id(&format!(
            "{}:{range:?}",
            url::Url::parse(url)
                .map(|mut u| {
                    u.set_query(None);
                    u.to_string()
                })
                .unwrap_or_default()
        ));
        let offset = if validator.is_some() && prior["identity"].as_str() == Some(&identity) {
            size
        } else {
            0
        };
        let requested =
            range.or_else(|| (offset > 0 && prior["complete"] != true).then_some((offset, None)));
        let mut resp = download_response(
            url,
            &task.origin,
            requested,
            if resume && offset > 0 && prior["complete"] != true {
                validator
            } else {
                None
            },
        )
        .await?;
        let status = resp.status().as_u16();
        if status == 416 {
            let _ = std::fs::remove_file(&metadata);
            return Err(i18n_err::key("error.downloadResumeValidation"));
        }
        if !resp.status().is_success() {
            return Err(if status == 401 || status == 403 {
                i18n_err::key("error.downloadLinkExpired")
            } else {
                i18n_err::fmt1("error.downloadServerHttp", status)
            });
        }
        let current_etag = resp
            .headers()
            .get("ETag")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let modified = resp
            .headers()
            .get("Last-Modified")
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned);
        let existing = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
        if prior["complete"] == true
            && prior["identity"].as_str() == Some(&identity)
            && existing > 0
            && existing <= cap
            && prior["length"].as_u64() == Some(existing)
            && resp.content_length() == Some(existing)
            && current_etag
                .as_deref()
                .is_some_and(|v| !v.starts_with("W/") && prior["etag"].as_str() == Some(v))
        {
            if !resume
                && self
                    .list()
                    .iter()
                    .find(|t| t.id == task.id)
                    .is_some_and(|t| t.bytes.saturating_add(existing) > MAX_BYTES)
            {
                return Err(i18n_err::key("error.downloadSizeLimit"));
            }
            self.update(&task.id, |t| {
                if resume {
                    t.bytes = existing;
                    t.total = Some(existing);
                } else {
                    t.bytes += existing;
                }
            })?;
            return Ok(());
        }
        let append = resume && offset > 0 && status == 206;
        if append && validator != current_etag.as_deref().or(modified.as_deref()) {
            let _ = std::fs::remove_file(&metadata);
            return Err(i18n_err::key("error.downloadFileChanged"));
        }
        if status == 206 {
            let actual = resp
                .headers()
                .get("Content-Range")
                .and_then(|v| v.to_str().ok())
                .ok_or_else(|| i18n_err::key("error.downloadContentRangeMissing"))?;
            let (start, end) = parse_content_range(actual)?;
            let (expected, last) = requested
                .ok_or_else(|| i18n_err::key("error.downloadUnexpectedPartialResponse"))?;
            if start != expected || last.is_some_and(|n| n != end) {
                return Err(i18n_err::key("error.downloadContentRangeMismatch"));
            }
            if append {
                let total = actual
                    .rsplit_once('/')
                    .and_then(|(_, value)| value.parse::<u64>().ok());
                if total.is_none() || end.checked_add(1) != total {
                    let _ = std::fs::remove_file(&metadata);
                    return Err(i18n_err::key("error.downloadResumeLengthMismatch"));
                }
            }
        } else if range.is_some() {
            return Err(i18n_err::key("error.downloadHlsRangesUnsupported"));
        }
        let length = resp.content_length();
        let mut count = if append { offset } else { 0 };
        if count > cap || length.is_some_and(|n| n > cap.saturating_sub(count)) {
            return Err(i18n_err::key("error.downloadSizeLimit"));
        }
        atomic_json(
            &metadata,
            &json!({"etag":current_etag,"modified":modified,"complete":false,"identity":identity}),
        )?;
        let mut f = tokio::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .append(append)
            .truncate(!append)
            .open(path)
            .await
            .map_err(io_error)?;
        let mut since = Instant::now();
        let mut received = 0;
        let transferred: Result<(), String> = async { loop {
            check_stop(stop)?;
            let started = Instant::now();
            let chunk = loop {
                check_stop(stop)?;
                if started.elapsed() > Duration::from_secs(20) { return Err(i18n_err::key("error.downloadReceiveTimeout")); }
                tokio::select! { chunk = resp.chunk() => { break chunk.map_err(|_| i18n_err::key("error.downloadConnectionInterrupted"))?; }, _ = tokio::time::sleep(Duration::from_millis(100)) => {} }
            };
            let Some(chunk) = chunk else { break };
            count += chunk.len() as u64; received += chunk.len() as u64;
            if count > cap || !resume && self.list().iter().find(|t|t.id==task.id).is_some_and(|t|t.bytes.saturating_add(count)>MAX_BYTES) { return Err(i18n_err::key("error.downloadSizeLimit")); }
            f.write_all(&chunk).await.map_err(io_error)?;
            if since.elapsed() > Duration::from_millis(700) {
                self.update(&task.id, |t| { if resume { t.bytes = count; t.total = length.map(|n| n + if append { offset } else { 0 }); } })?;
                since = Instant::now();
            }
        }
        Ok(()) }.await;
        f.sync_all().await.map_err(io_error)?;
        transferred?;
        if received == 0 || length.is_some_and(|n| n != received) {
            return Err(i18n_err::key("error.downloadFileIncomplete"));
        }
        if range.is_some_and(|(a, b)| b.is_some_and(|b| b - a + 1 != received)) {
            return Err(i18n_err::key("error.downloadHlsSegmentLength"));
        }
        atomic_json(
            &metadata,
            &json!({"etag":current_etag,"modified":modified,"complete":true,"identity":identity,"length":count}),
        )?;
        self.update(&task.id, |t| {
            if resume {
                t.bytes = count;
                t.total = Some(count);
            } else {
                t.bytes += count;
            }
        })?;
        Ok(())
    }
    async fn merge(
        &self,
        app: &tauri::AppHandle,
        task: &Task,
        plans: &[Plan],
        scope: &DownloadScope,
        stop: &AtomicU8,
    ) -> Result<(), String> {
        let tool = app
            .path()
            .resource_dir()
            .map_err(|_| i18n_err::key("error.downloadMuxToolLocate"))?
            .join("ffmpeg");
        #[cfg(debug_assertions)]
        let tool = if tool.is_file() {
            tool
        } else {
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("binaries/ffmpeg-universal-apple-darwin")
        };
        remux(&tool, &self.work(task), plans.len() > 1, stop).await?;
        scope.ensure_current(app)?;
        check_stop(stop)?;
        validate_mp4(&self.work(task).join("completed.mp4"))?;
        publish_file(
            &self.work(task).join("completed.mp4"),
            &task.destination,
            stop,
        )
        .await
    }
}
fn live(status: &str) -> bool {
    matches!(
        status,
        "preparing" | "downloading" | "merging" | "pausing" | "cancelling"
    )
}
fn check_stop(stop: &AtomicU8) -> Result<(), String> {
    if stop.load(Ordering::SeqCst) == 0 {
        Ok(())
    } else {
        Err(i18n_err::key("error.downloadStopped"))
    }
}
const SCOPE_CHANGED: &str = "error.downloadScopeChanged";
#[derive(PartialEq, Eq)]
struct DownloadScope {
    source_id: String,
    origin: String,
    owner: String,
    session_revision: u64,
    network: crate::net::RequestScope,
}
impl DownloadScope {
    fn capture(app: &tauri::AppHandle) -> Self {
        let origin = crate::net::base();
        let state = app.state::<crate::api::Api>();
        let source_id = crate::source::commands::active_source_id();
        let session_revision = state.session.revision(&source_id);
        let owner = crate::playback_log::resource_id(
            &state.session.user(&source_id, &origin)["id"].to_string(),
        );
        Self {
            source_id,
            origin,
            owner,
            session_revision,
            network: crate::net::request_scope(),
        }
    }

    fn owns(&self, task: &Task) -> bool {
        self.source_id == task.source_id && self.origin == task.origin && self.owner == task.owner
    }

    fn matches_task(&self, task: &Task) -> Result<(), String> {
        if self.owns(task) {
            Ok(())
        } else {
            Err(i18n_err::key("error.downloadScopeMismatch"))
        }
    }

    fn ensure_current(&self, app: &tauri::AppHandle) -> Result<(), String> {
        if *self == Self::capture(app) {
            Ok(())
        } else {
            Err(i18n_err::key(SCOPE_CHANGED))
        }
    }
}

/// 与播放器共用固定 DNS 的 HTTP 客户端及逐跳目标检查，下载正文流式落盘。
async fn download_response(
    raw: &str,
    origin: &str,
    range: Option<(u64, Option<u64>)>,
    validator: Option<&str>,
) -> Result<reqwest::Response, String> {
    use reqwest::header::{IF_RANGE, LOCATION, RANGE};
    let mut next = crate::network_policy::parse_target(raw)?;
    tokio::time::timeout(Duration::from_secs(20), async {
        for _ in 0..=5 {
            let public_dns = crate::net::prefers_public_dns(next.host_str().unwrap_or_default());
            let (target, client) = crate::net::client_for_dns(next.as_str(), public_dns).await?;
            let mut headers =
                crate::media_referer::resolve_media_headers(origin, next.as_str(), Some(&target));
            headers.identity_encoding = true;
            let request = client
                .get(target.clone())
                .timeout(Duration::from_secs(24 * 3600));
            let mut request = headers.apply(request, &target);
            if let Some((start, end)) = range {
                let end = end.map(|value| value.to_string()).unwrap_or_default();
                request = request.header(RANGE, format!("bytes={start}-{end}"));
                if let Some(validator) = validator {
                    request = request.header(IF_RANGE, validator);
                }
            }
            let response = request
                .send()
                .await
                .map_err(|error| crate::net::err_text(&error))?;
            if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Ok(response);
            }
            let location = response
                .headers()
                .get(LOCATION)
                .and_then(|value| value.to_str().ok())
                .ok_or_else(|| i18n_err::key("error.downloadRedirectInvalid"))?;
            next = crate::network_policy::redirect_target(&target, location)?;
        }
        Err(i18n_err::key("error.downloadRedirectTooMany"))
    })
    .await
    .map_err(|_| i18n_err::key("error.downloadConnectionTimeout"))?
}

fn select_url(info: &Value, source: &str) -> Result<String, String> {
    let (stream, legacy) = match source {
        "main" => ("main", "video_url"),
        "hevc" => ("hevc", "video_url_hevc"),
        _ => return Err(i18n_err::key("error.downloadStreamInvalid")),
    };
    let raw = [info["streams"][stream].as_str(), info[legacy].as_str()]
        .into_iter()
        .flatten()
        .find(|s| !s.trim().is_empty())
        .ok_or_else(|| i18n_err::key("error.downloadStreamUnavailable"))?;
    crate::network_policy::parse_target(raw)?;
    Ok(raw.into())
}
fn select_quality_url(
    info: &Value,
    quality_id: &str,
    height: Option<u64>,
) -> Result<String, String> {
    let entry = info["qualities"]
        .as_array()
        .and_then(|entries| {
            entries.iter().find(|entry| {
                entry["id"]
                    .as_str()
                    .is_some_and(|id| id.trim() == quality_id)
                    && height.is_none_or(|height| entry["height"].as_u64() == Some(height))
            })
        })
        .ok_or_else(|| i18n_err::key(QUALITY_UNAVAILABLE))?;
    let url = entry["url"]
        .as_str()
        .ok_or_else(|| i18n_err::key(QUALITY_UNAVAILABLE))?
        .trim();
    crate::network_policy::parse_target(url)?;
    Ok(url.into())
}

fn safe_name(title: &str) -> String {
    let s: String = title
        .chars()
        .filter(|c| !c.is_control() && !"/\\:*?\"<>|".contains(*c))
        .take(70)
        .collect();
    if s.trim().is_empty() {
        "HGhubX".into()
    } else {
        s.trim().into()
    }
}
fn parse_content_range(raw: &str) -> Result<(u64, u64), String> {
    let value = raw
        .strip_prefix("bytes ")
        .and_then(|s| s.split_once('/'))
        .ok_or_else(|| i18n_err::key("error.downloadRangeInvalid"))?
        .0;
    let (a, b) = value
        .split_once('-')
        .ok_or_else(|| i18n_err::key("error.downloadRangeInvalid"))?;
    let a = a
        .parse::<u64>()
        .map_err(|_| i18n_err::key("error.downloadRangeInvalid"))?;
    let b = b
        .parse::<u64>()
        .map_err(|_| i18n_err::key("error.downloadRangeInvalid"))?;
    if a > b {
        return Err(i18n_err::key("error.downloadRangeInvalid"));
    }
    Ok((a, b))
}
fn join_url(base: &url::Url, target: &str) -> Result<String, String> {
    let url = base
        .join(target)
        .map_err(|_| i18n_err::key("error.downloadHlsUrlInvalid"))?;
    crate::network_policy::parse_target(url.as_str())?;
    Ok(url.to_string())
}
async fn manifest(raw: &str, origin: &str) -> Result<(url::Url, Vec<u8>), String> {
    let mut response = download_response(raw, origin, None, None).await?;
    if !response.status().is_success() {
        return Err(i18n_err::fmt1(
            "error.downloadPlaylistHttp",
            response.status().as_u16(),
        ));
    }
    let base = response.url().clone();
    let mut bytes = vec![];
    loop {
        let chunk = tokio::time::timeout(Duration::from_secs(20), response.chunk())
            .await
            .map_err(|_| i18n_err::key("error.downloadPlaylistTimeout"))?
            .map_err(|_| i18n_err::key("error.downloadPlaylistReceive"))?;
        let Some(chunk) = chunk else { break };
        if bytes.len() + chunk.len() > 4 * 1024 * 1024 {
            return Err(i18n_err::key("error.downloadPlaylistTooLarge"));
        }
        bytes.extend_from_slice(&chunk);
    }
    if !bytes.starts_with(b"#EXTM3U") {
        return Err(i18n_err::key("error.downloadNotHlsPlaylist"));
    }
    if let Ok(playlist) = std::str::from_utf8(&bytes) {
        crate::media_referer::propagate_hls_headers(raw, playlist);
    }
    Ok((base, bytes))
}
#[derive(Debug)]
struct Asset {
    url: String,
    name: String,
    range: Option<(u64, Option<u64>)>,
    key: bool,
}
#[derive(Debug)]
struct Plan {
    name: String,
    body: Vec<u8>,
    assets: Vec<Asset>,
}
fn localize(mut p: m3u8_rs::MediaPlaylist, base: &url::Url, stem: &str) -> Result<Plan, String> {
    if !p.end_list || p.segments.is_empty() || p.segments.len() > 20000 || p.i_frames_only {
        return Err(i18n_err::key("error.downloadNotCompleteVod"));
    }
    let mut assets = vec![];
    let mut last: Option<(String, u64)> = None;
    let mut shared: HashMap<(String, Option<(u64, Option<u64>)>, bool), String> = HashMap::new();
    p.unknown_tags.clear();
    p.start = None;
    for (i, seg) in p.segments.iter_mut().enumerate() {
        if !seg.duration.is_finite() || seg.duration <= 0.0 {
            return Err(i18n_err::key("error.downloadHlsDurationInvalid"));
        }
        seg.unknown_tags.clear();
        seg.daterange = None;
        seg.title = None;
        if let Some(key) = &mut seg.key {
            if key.method != m3u8_rs::KeyMethod::None {
                if key.method != m3u8_rs::KeyMethod::AES128
                    || key.keyformat.as_deref().is_some_and(|v| v != "identity")
                {
                    return Err(i18n_err::key("error.downloadHlsEncryptionUnsupported"));
                }
                if key.iv.as_ref().is_some_and(|v| {
                    !v.starts_with("0x")
                        || v.len() < 3
                        || v.len() > 34
                        || !v[2..].chars().all(|c| c.is_ascii_hexdigit())
                }) {
                    return Err(i18n_err::key("error.downloadHlsKeyIvInvalid"));
                }
                key.keyformat = None;
                key.keyformatversions = None;
                let raw = key
                    .uri
                    .as_deref()
                    .ok_or_else(|| i18n_err::key("error.downloadHlsKeyUrlMissing"))?;
                let name = format!("{stem}-{i}-key.bin");
                let url = join_url(base, raw)?;
                let identity = (url.clone(), None, true);
                if let Some(existing) = shared.get(&identity) {
                    key.uri = Some(existing.clone());
                } else {
                    shared.insert(identity, name.clone());
                    assets.push(Asset {
                        url,
                        name: name.clone(),
                        range: None,
                        key: true,
                    });
                    key.uri = Some(name);
                }
            }
        }
        if let Some(map) = &mut seg.map {
            let url = join_url(base, &map.uri)?;
            let name = format!("{stem}-{i}-init.bin");
            let range = match map.byte_range.take() {
                Some(r) => Some((
                    r.offset
                        .ok_or_else(|| i18n_err::key("error.downloadHlsInitRangeMissingStart"))?,
                    Some(
                        r.offset
                            .unwrap()
                            .checked_add(r.length)
                            .and_then(|n| n.checked_sub(1))
                            .ok_or_else(|| i18n_err::key("error.downloadHlsRangeOverflow"))?,
                    ),
                )),
                None => None,
            };
            let identity = (url.clone(), range, false);
            map.other_attributes.clear();
            if let Some(existing) = shared.get(&identity) {
                map.uri = existing.clone();
            } else {
                shared.insert(identity, name.clone());
                map.uri = name.clone();
                assets.push(Asset {
                    url,
                    name,
                    range,
                    key: false,
                });
            }
        }
        let url = join_url(base, &seg.uri)?;
        let range = if let Some(r) = seg.byte_range.take() {
            if r.length == 0 {
                return Err(i18n_err::key("error.downloadHlsRangeEmpty"));
            }
            let start = r
                .offset
                .or_else(|| last.as_ref().filter(|(u, _)| u == &url).map(|(_, n)| *n))
                .ok_or_else(|| i18n_err::key("error.downloadHlsRangeMissingStart"))?;
            let end = start
                .checked_add(r.length)
                .ok_or_else(|| i18n_err::key("error.downloadHlsRangeOverflow"))?;
            last = Some((url.clone(), end));
            Some((start, Some(end - 1)))
        } else {
            last = None;
            None
        };
        let name = format!("{stem}-{i}.bin");
        seg.uri = name.clone();
        assets.push(Asset {
            url,
            name,
            range,
            key: false,
        });
    }
    let mut body = format!(
        "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:{}\n#EXT-X-MEDIA-SEQUENCE:{}\n",
        p.target_duration.max(1),
        p.media_sequence
    );
    if p.discontinuity_sequence > 0 {
        body.push_str(&format!(
            "#EXT-X-DISCONTINUITY-SEQUENCE:{}\n",
            p.discontinuity_sequence
        ));
    }
    for seg in &p.segments {
        if seg.discontinuity {
            body.push_str("#EXT-X-DISCONTINUITY\n");
        }
        if let Some(key) = &seg.key {
            if key.method == m3u8_rs::KeyMethod::None {
                body.push_str("#EXT-X-KEY:METHOD=NONE\n");
            } else {
                body.push_str(&format!(
                    "#EXT-X-KEY:METHOD=AES-128,URI=\"{}\"",
                    key.uri.as_deref().unwrap()
                ));
                if let Some(iv) = &key.iv {
                    body.push_str(&format!(",IV={iv}"));
                }
                body.push('\n');
            }
        }
        if let Some(map) = &seg.map {
            if seg
                .key
                .as_ref()
                .is_some_and(|k| k.method == m3u8_rs::KeyMethod::AES128 && k.iv.is_none())
            {
                return Err(i18n_err::key("error.downloadHlsInitIvMissing"));
            }
            body.push_str(&format!("#EXT-X-MAP:URI=\"{}\"\n", map.uri));
        }
        body.push_str(&format!("#EXTINF:{},\n{}\n", seg.duration, seg.uri));
    }
    body.push_str("#EXT-X-ENDLIST\n");
    Ok(Plan {
        name: format!("{stem}.m3u8"),
        body: body.into_bytes(),
        assets,
    })
}
fn validate_mp4(path: &Path) -> Result<(), String> {
    use std::io::{Read, Seek, SeekFrom};
    let mut f = std::fs::File::open(path).map_err(io_error)?;
    let length = f.metadata().map_err(io_error)?.len();
    let (mut offset, mut movie, mut data, mut format) = (0u64, false, false, false);
    for _ in 0..100000 {
        if offset == length {
            break;
        }
        if length - offset < 8 {
            return Err(i18n_err::key("error.downloadMp4TruncatedEnd"));
        }
        f.seek(SeekFrom::Start(offset)).map_err(io_error)?;
        let mut h = [0u8; 8];
        f.read_exact(&mut h).map_err(io_error)?;
        let mut size = u32::from_be_bytes(h[..4].try_into().unwrap()) as u64;
        let mut header = 8;
        if size == 1 {
            let mut b = [0; 8];
            f.read_exact(&mut b).map_err(io_error)?;
            size = u64::from_be_bytes(b);
            header = 16;
        }
        if size == 0 {
            size = length - offset
        }
        if size < header || size > length - offset {
            return Err(i18n_err::key("error.downloadMp4TruncatedData"));
        }
        movie |= &h[4..] == b"moov";
        data |= &h[4..] == b"mdat" && size > header;
        format |= &h[4..] == b"ftyp";
        offset += size;
    }
    if offset != length || !movie || !data || !format {
        return Err(i18n_err::key("error.downloadMp4Invalid"));
    }
    Ok(())
}
fn sandbox_profile(tool: &Path, work: &Path) -> Result<String, String> {
    let tool = tool
        .canonicalize()
        .map_err(|_| i18n_err::key("error.downloadMuxToolMissing"))?;
    let work = work.canonicalize().map_err(io_error)?;
    let quote = |p: &Path| -> Result<String, String> {
        let s = p
            .to_str()
            .ok_or_else(|| i18n_err::key("error.downloadPathEncoding"))?;
        if s.chars().any(|c| c.is_control()) {
            return Err(i18n_err::key("error.downloadPathControlChars"));
        }
        serde_json::to_string(s).map_err(|_| i18n_err::key("error.downloadPathEncoding"))
    };
    Ok(format!("(version 1)(deny default)(allow process-exec (literal {}))(allow file-read-metadata)(allow file-read* (literal \"/\")(literal {})(subpath {})(subpath \"/System/Library\")(subpath \"/usr/lib\")(literal \"/dev/null\"))(allow file-write* (subpath {})(literal \"/dev/null\"))(allow sysctl-read)(allow mach-lookup)",quote(&tool)?,quote(&tool)?,quote(&work)?,quote(&work)?))
}
async fn remux(tool: &Path, work: &Path, audio: bool, stop: &AtomicU8) -> Result<(), String> {
    use std::process::{Command, Stdio};
    if !cfg!(target_os = "macos") {
        return Err(i18n_err::key("error.downloadMuxUnsupported"));
    }
    let output = work.join("completed.mp4");
    let _ = std::fs::remove_file(&output);
    let profile = sandbox_profile(tool, work)?;
    let mut cmd = Command::new("/usr/bin/sandbox-exec");
    cmd.arg("-p")
        .arg(profile)
        .arg(tool)
        .args([
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-y",
            "-protocol_whitelist",
            "file,crypto",
            "-allowed_extensions",
            "ALL",
            "-extension_picky",
            "0",
            "-i",
        ])
        .arg(work.join("video.m3u8"));
    if audio {
        cmd.args([
            "-protocol_whitelist",
            "file,crypto",
            "-allowed_extensions",
            "ALL",
            "-extension_picky",
            "0",
            "-i",
        ])
        .arg(work.join("audio.m3u8"));
    }
    cmd.args([
        "-map",
        "0:v:0",
        "-map",
        if audio { "1:a:0" } else { "0:a:0?" },
        "-c",
        "copy",
        "-movflags",
        "+faststart",
        "-f",
        "mp4",
    ])
    .arg(&output)
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|_| i18n_err::key("error.downloadMuxToolStart"))?;
    let mut stderr = child
        .stderr
        .take()
        .ok_or_else(|| i18n_err::key("error.downloadMuxStatus"))?;
    let drain = std::thread::spawn(move || {
        use std::io::Read;
        let mut block = [0; 2048];
        let mut saved = vec![];
        while let Ok(n) = stderr.read(&mut block) {
            if n == 0 {
                break;
            }
            if saved.len() < 8192 {
                saved.extend_from_slice(&block[..n.min(8192 - saved.len())]);
            }
        }
        saved
    });
    let started = Instant::now();
    let result = loop {
        if stop.load(Ordering::SeqCst) != 0 || started.elapsed() > Duration::from_secs(1800) {
            let _ = child.kill();
            let _ = child.wait();
            break Err(i18n_err::key("error.downloadMuxStopped"));
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                break if status.success() {
                    Ok(())
                } else {
                    Err(i18n_err::key("error.downloadMuxFailed"))
                }
            }
            Ok(None) => tokio::time::sleep(Duration::from_millis(80)).await,
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(i18n_err::key("error.downloadMuxStatus"));
            }
        }
    };
    let logs = drain.join().unwrap_or_default();
    let _ = std::fs::write(work.join("merge-diagnostic.log"), logs);
    if result.is_err() {
        let _ = std::fs::remove_file(output);
    }
    result
}

async fn publish_file(input: &Path, destination: &Path, stop: &AtomicU8) -> Result<(), String> {
    if destination.exists() {
        return Err(i18n_err::key("error.downloadDestinationExists"));
    }
    let temp = destination.with_file_name(format!(
        ".hghubx-{}-{}-{}.part",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    ));
    let mut created = false;
    let result: Result<(), String> = async {
        let mut src = tokio::fs::File::open(input).await.map_err(io_error)?;
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut dest = options.open(&temp).await.map_err(io_error)?;
        created = true;
        let mut block = vec![0u8; 64 * 1024];
        loop {
            check_stop(stop)?;
            let n = src.read(&mut block).await.map_err(io_error)?;
            if n == 0 {
                break;
            }
            dest.write_all(&block[..n]).await.map_err(io_error)?;
        }
        dest.sync_all().await.map_err(io_error)?;
        check_stop(stop)?;
        std::fs::hard_link(&temp, destination)
            .map_err(|_| i18n_err::key("error.downloadPublishFailed"))?;
        Ok(())
    }
    .await;
    if created {
        let _ = std::fs::remove_file(&temp);
    }
    result
}
#[tauri::command]
pub fn download_list(
    app: tauri::AppHandle,
    state: State<'_, Downloads>,
) -> Result<Vec<Task>, String> {
    if let Some(error) = &state.0.load_error {
        return Err(error.clone());
    }
    let scope = DownloadScope::capture(&app);
    Ok(state
        .list()
        .into_iter()
        .filter(|task| scope.owns(task))
        .collect())
}
#[tauri::command]
pub async fn download_add(
    app: tauri::AppHandle,
    state: State<'_, Downloads>,
    video_id: i64,
    ep: u32,
    title: String,
    source: String,
    height: Option<u64>,
    expected_source_id: String,
    quality_id: Option<String>,
    episode_label: Option<String>,
) -> Result<Option<Task>, String> {
    if video_id <= 0
        || ep == 0
        || ep > 100000
        || !matches!(source.as_str(), "main" | "hevc")
        || height.is_some_and(|height| height == 0 || height > 16384)
        || quality_id
            .as_ref()
            .is_some_and(|id| id.is_empty() || id.len() > 128 || id.chars().any(char::is_control))
    {
        return Err(i18n_err::key("error.downloadParametersInvalid"));
    }
    let scope = DownloadScope::capture(&app);
    if scope.source_id.is_empty() || scope.source_id != expected_source_id {
        return Err(i18n_err::key(SCOPE_CHANGED));
    }
    let title = safe_name(&title);
    let episode_label = episode_label
        .filter(|label| !label.trim().is_empty())
        .map(|label| safe_name(&label))
        .unwrap_or_else(|| ep.to_string());
    if SAVE_DIALOG_OPEN.swap(true, Ordering::AcqRel) {
        return Err(i18n_err::key("error.downloadSaveDialogOpen"));
    }
    let _dialog = SaveDialog;
    let path = {
        use tauri_plugin_dialog::DialogExt;
        let (send, receive) = tokio::sync::oneshot::channel();
        app.dialog()
            .file()
            .set_file_name(format!("{title}-{episode_label}.mp4"))
            .add_filter("MP4", &["mp4"])
            .save_file(move |file| {
                let _ = send.send(file);
            });
        receive
            .await
            .map_err(|_| i18n_err::key("error.downloadSaveDialogClosed"))?
            .map(|file| {
                file.into_path()
                    .map_err(|_| i18n_err::key("error.downloadSaveLocationInvalid"))
            })
            .transpose()?
    };
    let Some(mut destination) = path else {
        return Ok(None);
    };
    destination.set_extension("mp4");
    if destination.exists() {
        return Err(i18n_err::key("error.downloadDestinationAlreadyTaken"));
    }
    let id = format!(
        "{}-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos(),
        NEXT.fetch_add(1, Ordering::SeqCst)
    );
    scope.ensure_current(&app)?;
    let task = Task {
        id,
        video_id,
        ep,
        title,
        source,
        height,
        quality_id,
        destination,
        status: "queued".into(),
        bytes: 0,
        total: None,
        parts: 0,
        total_parts: 0,
        error: None,
        source_id: scope.source_id,
        origin: scope.origin,
        owner: scope.owner,
    };
    let task = state.add(task)?;
    state.pump(app);
    Ok(Some(task))
}
#[tauri::command]
pub fn download_action(
    app: tauri::AppHandle,
    state: State<'_, Downloads>,
    id: String,
    action: String,
) -> Result<(), String> {
    let scope = DownloadScope::capture(&app);
    let mut tasks = state.0.tasks.lock().unwrap();
    let index = tasks
        .iter()
        .position(|task| task.id == id)
        .ok_or_else(|| i18n_err::key("error.downloadTaskMissing"))?;
    let task = tasks[index].clone();
    scope.matches_task(&task)?;
    match action.as_str() {
        "pause" | "cancel" | "resume" => {
            let next = match (action.as_str(), task.status.as_str()) {
                ("pause", "queued") => ("paused", STOP_PAUSE),
                ("pause", "preparing" | "downloading" | "merging") => ("pausing", STOP_PAUSE),
                ("cancel", "preparing" | "downloading" | "merging" | "pausing") => {
                    ("cancelling", STOP_CANCEL)
                }
                ("cancel", "queued" | "paused" | "interrupted" | "failed") => {
                    ("cancelled", STOP_CANCEL)
                }
                ("resume", "paused" | "interrupted" | "failed") => ("queued", 0),
                _ => return Err(i18n_err::key("error.downloadTaskStateChanged")),
            };
            tasks[index].status = next.0.into();
            tasks[index].error = None;
            if let Err(error) = state.save(&tasks) {
                tasks[index] = task;
                return Err(error);
            }
            state.control(&id).store(next.1, Ordering::SeqCst);
            drop(tasks);
            if next.0 == "cancelled" {
                let _ = std::fs::remove_dir_all(state.work(&task));
            } else if next.0 == "queued" {
                state.pump(app);
            }
        }
        "reveal" => {
            if task.status != "completed" || !task.destination.is_file() {
                return Err(i18n_err::key("error.downloadCompletedFileMissing"));
            }
            drop(tasks);
            tauri_plugin_opener::reveal_item_in_dir(&task.destination)
                .map_err(|_| i18n_err::key("error.downloadRevealFailed"))?;
        }
        "remove" => {
            if live(&task.status) || task.status == "queued" {
                return Err(i18n_err::key("error.downloadPauseOrCancelFirst"));
            }
            tasks.remove(index);
            if let Err(error) = state.save(&tasks) {
                tasks.insert(index, task);
                return Err(error);
            }
            state.0.controls.lock().unwrap().remove(&id);
            drop(tasks);
            let _ = std::fs::remove_dir_all(state.work(&task));
        }
        _ => return Err(i18n_err::key("error.downloadActionUnknown")),
    }
    Ok(())
}
#[cfg(test)]
mod tests {
    use super::*;
    fn temp() -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "hghubx-download-test-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        private_dir(&p).unwrap();
        p
    }
    fn task() -> Task {
        Task {
            id: "1".into(),
            video_id: 1,
            ep: 1,
            title: "fixture".into(),
            source: "main".into(),
            height: None,
            quality_id: None,
            destination: PathBuf::from("fixture.mp4"),
            status: "queued".into(),
            bytes: 0,
            total: None,
            parts: 0,
            total_parts: 0,
            error: None,
            source_id: "fixture-source".into(),
            origin: "https://example.com".into(),
            owner: "guest".into(),
        }
    }
    #[test]
    fn task_restart_is_interrupted_and_does_not_autostart() {
        let p = temp();
        let m = Downloads::load(p.clone()).unwrap();
        m.add(task()).unwrap();
        assert_eq!(
            Downloads::load(p.clone()).unwrap().list()[0].status,
            "interrupted"
        );
        assert!(m.add(task()).is_err());
        std::fs::remove_dir_all(p).unwrap();
    }
    #[test]
    fn queue_scope_separates_video_sources_accounts_and_lines() {
        let p = temp();
        let manager = Downloads::load(p.clone()).unwrap();
        let task = task();
        manager.add(task.clone()).unwrap();
        let scope = DownloadScope {
            source_id: task.source_id.clone(),
            origin: task.origin.clone(),
            owner: task.owner.clone(),
            session_revision: 0,
            network: crate::net::request_scope(),
        };
        assert!(scope.owns(&task));
        let mut other = task.clone();
        other.id = "2".into();
        other.source_id = "other-source".into();
        assert!(!scope.owns(&other));
        manager.add(other).unwrap();
        let mut other = task.clone();
        other.owner = "other-account".into();
        assert!(!scope.owns(&other));
        let mut other = task;
        other.origin = "https://other.example".into();
        assert!(!scope.owns(&other));
        std::fs::remove_dir_all(p).unwrap();
    }

    #[test]
    fn source_selection_never_uses_preview() {
        assert!(select_url(
            &json!({"streams":{"preview":"https://example.com/preview"}}),
            "main"
        )
        .is_err());
        assert!(select_url(&json!({"video_url":"file:///etc/passwd"}), "main").is_err());
    }
    #[test]
    fn declared_quality_requires_the_same_id_and_resolution() {
        let info = json!({"qualities": [
            {"id":"low","url":"https://example.com/480.m3u8","height":480},
            {"id":"high","url":"https://example.com/1080.m3u8","height":1080}
        ]});
        assert_eq!(
            select_quality_url(&info, "low", Some(480)).unwrap(),
            "https://example.com/480.m3u8"
        );
        for (id, height) in [("low", Some(1080)), ("missing", None)] {
            assert_eq!(
                select_quality_url(&info, id, height).unwrap_err(),
                "error.downloadQualityUnavailable"
            );
        }
    }

    #[test]
    fn unsafe_names_and_invalid_ranges_are_rejected() {
        assert_eq!(safe_name("../a/\\b\n"), "..ab");
        assert!(parse_content_range("bytes 4-3/10").is_err());
        assert_eq!(parse_content_range("bytes 4-8/10").unwrap(), (4, 8));
    }
    #[test]
    fn hls_localization_keeps_ranges_and_removes_remote_references() {
        let bytes=b"#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n#EXT-X-BYTERANGE:10@5\nchunk.ts\n#EXTINF:2,\n#EXT-X-BYTERANGE:5\nchunk.ts\n#EXT-X-ENDLIST\n";
        let p = m3u8_rs::parse_media_playlist_res(bytes).unwrap();
        let plan = localize(
            p,
            &url::Url::parse("https://example.com/v/list.m3u8").unwrap(),
            "video",
        )
        .unwrap();
        assert_eq!(plan.assets[1].range, Some((15, Some(19))));
        let body = String::from_utf8(plan.body).unwrap();
        assert!(!body.contains("https:"));
        assert!(!body.contains("BYTERANGE"));
    }
    #[test]
    fn live_and_drm_are_not_silently_downloaded() {
        for text in ["#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\na.ts\n","#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"a.key\"\n#EXTINF:2,\na.ts\n#EXT-X-ENDLIST\n"]{let p=m3u8_rs::parse_media_playlist_res(text.as_bytes()).unwrap();assert!(localize(p,&url::Url::parse("https://example.com/list.m3u8").unwrap(),"video").is_err());}
    }
    #[test]
    fn failed_status_save_remains_retryable_without_overwriting_records() {
        let p = temp();
        let m = Downloads::load(p.clone()).unwrap();
        m.add(task()).unwrap();
        let before = std::fs::read(p.join("tasks.json")).unwrap();
        std::fs::create_dir(p.join("tasks.json.tmp")).unwrap();
        assert!(m
            .finish("1", Err("测试暂停".into()), &AtomicU8::new(STOP_PAUSE))
            .is_err());
        assert_eq!(m.list()[0].status, "failed");
        assert_eq!(before, std::fs::read(p.join("tasks.json")).unwrap());
        std::fs::remove_dir(p.join("tasks.json.tmp")).unwrap();
        m.update("1", |t| t.status = "queued".into()).unwrap();
        assert_eq!(m.list()[0].status, "queued");
        std::fs::remove_dir_all(p).unwrap();
    }
    #[test]
    fn corrupt_or_traversing_task_records_are_preserved() {
        let p = temp();
        let file = p.join("tasks.json");
        std::fs::write(&file, b"corrupt").unwrap();
        assert!(Downloads::load(p.clone()).is_err());
        let unavailable = Downloads::unavailable(p.clone(), "bad record".into());
        assert!(unavailable.add(task()).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), b"corrupt");
        let mut t = task();
        t.id = "../session".into();
        atomic_json(&file, &vec![t]).unwrap();
        assert!(Downloads::load(p.clone()).is_err());
        std::fs::remove_dir_all(p).unwrap();
    }

    #[tokio::test]
    #[ignore = "由 scripts/test-video-download.mjs 提供本地媒体与 HTTP fixture"]
    async fn fixture_download_pipeline() {
        let base = std::env::var("HGHUBX_DOWNLOAD_FIXTURE_URL").expect("请通过下载测试脚本执行");
        let report = PathBuf::from(std::env::var("HGHUBX_DOWNLOAD_TEST_REPORT").unwrap());
        let p = temp();
        crate::proxy::bind(&p);
        crate::proxy::set("direct", "").unwrap();
        let manager = Downloads::load(p.clone()).unwrap();
        let mut t = task();
        t.origin = base.clone();
        manager.add(t.clone()).unwrap();
        let stop = AtomicU8::new(0);
        let mut checks = vec![];
        let url = |path: &str| format!("{base}{path}");
        let path = p.join("direct.mp4");
        manager
            .fetch(&t, &url("/video.mp4"), None, &path, MAX_BYTES, true, &stop)
            .await
            .unwrap();
        validate_mp4(&path).unwrap();
        checks.push("MP4 实际流式下载及完整性校验");
        let original = std::fs::read(&path).unwrap();
        std::fs::write(&path, &original[..original.len() / 2]).unwrap();
        let metadata = path.with_extension("meta.json");
        let mut meta: Value = serde_json::from_slice(&std::fs::read(&metadata).unwrap()).unwrap();
        meta["complete"] = json!(false);
        atomic_json(&metadata, &meta).unwrap();
        manager
            .fetch(&t, &url("/video.mp4"), None, &path, MAX_BYTES, true, &stop)
            .await
            .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), original);
        checks.push("MP4 Range 续传字节一致");
        manager
            .fetch(
                &t,
                &url("/no-range.mp4"),
                None,
                &path,
                MAX_BYTES,
                true,
                &stop,
            )
            .await
            .unwrap();
        std::fs::write(&path, &original[..original.len() / 2]).unwrap();
        let mut meta: Value = serde_json::from_slice(&std::fs::read(&metadata).unwrap()).unwrap();
        meta["complete"] = json!(false);
        atomic_json(&metadata, &meta).unwrap();
        manager
            .fetch(
                &t,
                &url("/no-range.mp4"),
                None,
                &path,
                MAX_BYTES,
                true,
                &stop,
            )
            .await
            .unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), original);
        checks.push("服务器忽略 Range 时安全重下");
        assert_eq!(
            manager
                .fetch(
                    &t,
                    &url("/wrong-range"),
                    Some((3, Some(7))),
                    &p.join("bad"),
                    100,
                    false,
                    &stop
                )
                .await
                .unwrap_err(),
            "error.downloadContentRangeMismatch"
        );
        assert_eq!(
            manager
                .fetch_once(
                    &t,
                    &url("/missing.mp4"),
                    None,
                    &p.join("missing"),
                    MAX_BYTES,
                    false,
                    &stop
                )
                .await
                .unwrap_err(),
            r#"@@i18n:["error.downloadServerHttp","404"]"#
        );
        checks.push("拒绝错误 Content-Range");
        assert!(manager
            .fetch(
                &t,
                &url("/video.mp4"),
                None,
                &p.join("oversize"),
                20,
                false,
                &stop
            )
            .await
            .is_err());
        checks.push("大小限制与失败路径");
        let mut cases = vec![
            ("plain", "/list.m3u8"),
            ("encrypted", "/encrypted.m3u8"),
            ("separate", "/master.m3u8"),
            ("byterange", "/ranged.m3u8"),
        ];
        if std::env::var("HGHUBX_HEVC_FIXTURE").as_deref() == Ok("1") {
            cases.push(("hevc", "/hevc.m3u8"));
        }
        for (name, remote) in cases {
            let work = p.join(name);
            private_dir(&work).unwrap();
            manager.update(&t.id, |t| t.bytes = 0).unwrap();
            let plans = manager.plan(&url(remote), &t).await.unwrap();
            for plan in &plans {
                for a in &plan.assets {
                    manager
                        .fetch(
                            &t,
                            &a.url,
                            a.range,
                            &work.join(&a.name),
                            MAX_PART,
                            false,
                            &stop,
                        )
                        .await
                        .unwrap();
                }
                std::fs::write(work.join(&plan.name), &plan.body).unwrap();
            }
            remux(
                &PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                    .join("binaries/ffmpeg-universal-apple-darwin"),
                &work,
                plans.len() > 1,
                &stop,
            )
            .await
            .unwrap();
            validate_mp4(&work.join("completed.mp4")).unwrap();
            std::fs::copy(
                work.join("completed.mp4"),
                report.parent().unwrap().join(format!("{name}.mp4")),
            )
            .unwrap();
            checks.push(match name {
                "plain" => "普通 HLS 实际合并",
                "encrypted" => "AES-128 默认与显式 IV",
                "separate" => "独立音轨合并",
                "hevc" => "HEVC/AAC 实际下载与合并",
                _ => "fMP4 初始化片段与 ByteRange",
            });
        }
        let mut selected = t.clone();
        selected.height = Some(360);
        let plans = manager
            .plan(&url("/qualities.m3u8"), &selected)
            .await
            .unwrap();
        assert!(plans[0].assets[0].url.ends_with("/hiseg000.ts"));
        assert_eq!(
            manager
                .plan(&url("/list.m3u8"), &selected)
                .await
                .unwrap_err(),
            QUALITY_UNAVAILABLE
        );
        selected.height = Some(720);
        assert_eq!(
            manager
                .plan(&url("/qualities.m3u8"), &selected)
                .await
                .unwrap_err(),
            QUALITY_UNAVAILABLE
        );
        checks.push("严格匹配指定清晰度，档位失效时拒绝保存其他画质");
        let work = p.join("plain");
        let plans = manager.plan(&url("/list.m3u8"), &t).await.unwrap();
        let a = &plans[0].assets[0];
        let modified = std::fs::metadata(work.join(&a.name))
            .unwrap()
            .modified()
            .unwrap();
        manager
            .fetch(
                &t,
                &a.url,
                a.range,
                &work.join(&a.name),
                MAX_PART,
                false,
                &stop,
            )
            .await
            .unwrap();
        assert_eq!(
            std::fs::metadata(work.join(&a.name))
                .unwrap()
                .modified()
                .unwrap(),
            modified
        );
        checks.push("已完成分片通过 ETag 校验后复用");
        let pause = Arc::new(AtomicU8::new(0));
        let flag = pause.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(250)).await;
            flag.store(1, Ordering::SeqCst);
        });
        let started = Instant::now();
        assert!(manager
            .fetch(
                &t,
                &url("/slow.mp4"),
                None,
                &p.join("paused.mp4"),
                MAX_BYTES,
                true,
                &pause
            )
            .await
            .is_err());
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(std::fs::metadata(p.join("paused.mp4")).unwrap().len() > 0);
        checks.push("接收中暂停及时停止并保留部分文件");
        let tool = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("binaries/ffmpeg-universal-apple-darwin");
        let stop = AtomicU8::new(2);
        assert!(remux(&tool, &work, false, &stop).await.is_err());
        checks.push("合并取消且不会产出完成文件");
        assert!(download_response("file:///etc/passwd", &base, None, None)
            .await
            .is_err());
        checks.push("下载传输拒绝本地文件协议");
        let outside = p.join("outside.mp4");
        std::fs::write(&outside, &original).unwrap();
        let profile = sandbox_profile(&tool, &work).unwrap();
        let result = std::process::Command::new("/usr/bin/sandbox-exec")
            .args(["-p", &profile])
            .arg(&tool)
            .args(["-v", "error", "-i"])
            .arg(&outside)
            .args(["-f", "mp4", "-c", "copy", "-y"])
            .arg(work.join("forbidden.mp4"))
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .unwrap();
        assert!(!result.success());
        checks.push("合并进程不能读取工作目录外的视频");
        assert!(validate_mp4(&p.join("bad")).is_err());
        if std::env::var("HGHUBX_DOWNLOAD_TEST_FINDER").as_deref() == Ok("1") {
            let completed_file = report.parent().unwrap().join("plain.mp4");
            tauri_plugin_opener::reveal_item_in_dir(completed_file).unwrap();
            checks.push("使用实际 Finder 系统调用定位本地生成的完成文件");
        }

        atomic_json(&report,&json!({"checks":checks,"passed":checks.len(),"environment":"真实 Rust 下载/网络/HLS/FFmpeg；本地 HTTP fixture、独立临时目录"})).unwrap();
        std::fs::remove_dir_all(p).unwrap();
    }
    #[tokio::test]
    async fn completed_file_never_overwrites_an_existing_file() {
        let p = temp();
        std::fs::write(p.join("input"), b"new").unwrap();
        std::fs::write(p.join("output"), b"old").unwrap();
        assert!(
            publish_file(&p.join("input"), &p.join("output"), &AtomicU8::new(0))
                .await
                .is_err()
        );
        assert_eq!(std::fs::read(p.join("output")).unwrap(), b"old");
        std::fs::remove_dir_all(p).unwrap();
    }
}
