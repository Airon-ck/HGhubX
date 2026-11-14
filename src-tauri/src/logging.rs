//! Shared UTC timestamps and the always-on debug journal.
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::Path;
use std::sync::Mutex;
use time::{format_description::well_known::Rfc3339, OffsetDateTime, UtcOffset};

static DEBUG_WRITER: Mutex<()> = Mutex::new(());
const MAX_DEBUG_FILE: usize = 2 * 1024 * 1024;
const MAX_DEBUG_RECORD: usize = 16 * 1024;

fn format_utc(at: OffsetDateTime) -> Result<String, String> {
    at.to_offset(UtcOffset::UTC)
        .format(&Rfc3339)
        .map_err(|_| "日志时间格式错误".to_string())
}

pub(crate) fn utc_timestamp() -> Result<String, String> {
    format_utc(OffsetDateTime::now_utc())
}

fn utf8_end(text: &str, limit: usize) -> usize {
    let mut end = text.len().min(limit);
    while !text.is_char_boundary(end) { end -= 1; }
    end
}

fn rotate_debug(dir: &Path) -> std::io::Result<()> {
    let previous = dir.join("debug.previous.log");
    match fs::remove_file(&previous) {
        Ok(()) => {},
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {},
        Err(error) => return Err(error),
    }
    fs::rename(dir.join("debug.log"), &previous)?;
    let mut file = fs::File::open(&previous)?;
    let len = file.metadata()?.len();
    // 旧版无界日志只读取末尾，避免轮转本身产生大内存峰值。
    if len > MAX_DEBUG_FILE as u64 {
        file.seek(SeekFrom::Start(len - MAX_DEBUG_FILE as u64))?;
        let mut tail = Vec::with_capacity(MAX_DEBUG_FILE);
        file.take(MAX_DEBUG_FILE as u64).read_to_end(&mut tail)?;
        let start = tail.iter().position(|byte| *byte == b'\n').map(|i| i + 1).unwrap_or(0);
        let text = String::from_utf8_lossy(&tail[start..]);
        fs::write(&previous, &text[..utf8_end(&text, MAX_DEBUG_FILE)])?;
    }
    Ok(())
}

pub(crate) fn append_debug(dir: &Path, message: &str) -> Result<(), String> {
    let _writer = DEBUG_WRITER.lock().map_err(|_| "日志锁失败")?;
    fs::create_dir_all(dir).map_err(|_| "无法创建日志目录")?;
    let at = utc_timestamp()?;
    let prefix = format!("[{at}] [pid={}] ", std::process::id());
    let mut record = String::new();
    let marker = format!("{prefix}[日志已截断]\n");
    let content_limit = MAX_DEBUG_RECORD - marker.len();
    let mut truncated = false;
    // Stamp continuation lines too, including stack traces, HTML errors and pretty JSON.
    for line in message.lines() {
        if record.len() + prefix.len() + 1 > content_limit { truncated = true; break; }
        let end = utf8_end(line, content_limit - record.len() - prefix.len() - 1);
        record.push_str(&prefix);
        record.push_str(&line[..end]);
        record.push('\n');
        if end < line.len() { truncated = true; break; }
    }
    if record.is_empty() {
        record.push_str(&prefix);
        record.push('\n');
    }
    if truncated { record.push_str(&marker); }
    let path = dir.join("debug.log");
    let size = match fs::metadata(&path) {
        Ok(meta) => meta.len(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => 0,
        Err(_) => return Err("无法读取调试日志大小".into()),
    };
    if size.saturating_add(record.len() as u64) > MAX_DEBUG_FILE as u64 {
        rotate_debug(dir).map_err(|_| "调试日志轮转失败")?;
    }
    OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .and_then(|mut f| f.write_all(record.as_bytes()))
        .map_err(|_| "无法写入调试日志".to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn test_dir() -> std::path::PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "hghubx-debug-log-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn debug_rotates_before_file_budget_and_keeps_latest_record() {
        let dir = test_dir();
        fs::write(dir.join("debug.log"), "x".repeat(MAX_DEBUG_FILE - 64)).unwrap();
        append_debug(&dir, &format!("new record {}\nlast line", "y".repeat(256))).unwrap();
        assert!(fs::metadata(dir.join("debug.log")).unwrap().len() <= MAX_DEBUG_FILE as u64);
        assert!(dir.join("debug.previous.log").exists());
        let text = fs::read_to_string(dir.join("debug.log")).unwrap();
        assert!(text.contains("new record") && text.contains("last line"));
        assert!(!text.starts_with('x'));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn huge_unicode_record_and_legacy_file_are_bounded() {
        let dir = test_dir();
        fs::write(dir.join("debug.log"), "旧记录🙂\n".repeat(MAX_DEBUG_FILE / 4)).unwrap();
        append_debug(&dir, &"新记录🙂\n".repeat(MAX_DEBUG_RECORD)).unwrap();
        let text = fs::read_to_string(dir.join("debug.log")).unwrap();
        assert!(text.len() <= MAX_DEBUG_RECORD); assert!(text.contains("截断"));
        assert!(fs::read_to_string(dir.join("debug.previous.log")).unwrap().len() <= MAX_DEBUG_FILE);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn repeated_rotations_keep_only_two_files_and_write_failure_keeps_other_data() {
        let dir = test_dir();
        for round in 0..3 {
            fs::write(dir.join("debug.log"), "x".repeat(MAX_DEBUG_FILE - 32)).unwrap();
            append_debug(&dir, &format!("latest {round}")).unwrap();
            assert!(fs::read_to_string(dir.join("debug.log")).unwrap().contains(&format!("latest {round}")));
            assert!(fs::metadata(dir.join("debug.previous.log")).unwrap().len() <= MAX_DEBUG_FILE as u64);
        }
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 2);
        fs::remove_file(dir.join("debug.log")).unwrap();
        fs::create_dir(dir.join("debug.log")).unwrap();
        fs::write(dir.join("session.json"), "fixture credentials").unwrap();
        assert!(append_debug(&dir, "cannot write into a directory").is_err());
        assert_eq!(fs::read_to_string(dir.join("session.json")).unwrap(), "fixture credentials");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn timestamps_are_utc_even_when_input_has_another_offset() {
        let instant = OffsetDateTime::from_unix_timestamp(0)
            .unwrap()
            .replace_nanosecond(123_456_789)
            .unwrap();
        for offset in [
            UtcOffset::UTC,
            UtcOffset::from_hms(8, 0, 0).unwrap(),
            UtcOffset::from_hms(-7, 0, 0).unwrap(),
        ] {
            assert_eq!(
                format_utc(instant.to_offset(offset)).unwrap(),
                "1970-01-01T00:00:00.123456789Z"
            );
        }
    }

    #[test]
    fn debug_errors_and_continuation_lines_have_utc_and_preserve_history() {
        let dir = test_dir();
        let path = dir.join("debug.log");
        fs::write(&path, "legacy entry without timestamp\n").unwrap();
        append_debug(&dir, "[api] api_feed → HTTP 503\r\n<html>\r\nerror\n").unwrap();
        append_debug(&dir, "[reject] failure\n    at handler").unwrap();
        append_debug(&dir, "").unwrap();
        let text = fs::read_to_string(&path).unwrap();
        let lines: Vec<_> = text.lines().collect();
        assert_eq!(lines[0], "legacy entry without timestamp");
        assert_eq!(lines.len(), 7);
        for line in &lines[1..] {
            let (at, rest) = line.strip_prefix('[').unwrap().split_once("] ").unwrap();
            assert!(at.ends_with('Z'));
            assert!(at.contains('T'));
            assert!(rest.starts_with(&format!("[pid={}] ", std::process::id())));
            assert!(!line.contains('\r'));
        }
        assert!(lines[1].ends_with("[api] api_feed → HTTP 503"));
        assert!(lines[5].ends_with("    at handler"));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn concurrent_multiline_records_remain_together() {
        let dir = test_dir();
        let writers: Vec<_> = (0..4)
            .map(|worker| {
                let dir = dir.clone();
                std::thread::spawn(move || {
                    for entry in 0..8 {
                        append_debug(
                            &dir,
                            &format!("start {worker}/{entry}\nend {worker}/{entry}"),
                        )
                        .unwrap();
                    }
                })
            })
            .collect();
        for writer in writers {
            writer.join().unwrap();
        }
        let text = fs::read_to_string(dir.join("debug.log")).unwrap();
        let lines: Vec<_> = text.lines().collect();
        assert_eq!(lines.len(), 64);
        for pair in lines.chunks_exact(2) {
            assert_eq!(pair[1], pair[0].replace("start ", "end "));
            assert!(pair[0].contains("Z] [pid="));
        }
        fs::remove_dir_all(dir).unwrap();
    }
}
