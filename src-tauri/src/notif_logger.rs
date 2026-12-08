use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

struct LoggerInner {
    log_path: PathBuf,
    old_path: PathBuf,
    file: Option<File>,
    current_size: u64,
    max_bytes: u64,
}

pub struct NotifLogger {
    inner: Mutex<LoggerInner>,
}

impl NotifLogger {
    pub fn new(log_dir: PathBuf) -> Self {
        Self::with_max_bytes(log_dir, MAX_LOG_BYTES)
    }

    fn with_max_bytes(log_dir: PathBuf, max_bytes: u64) -> Self {
        let _ = fs::create_dir_all(&log_dir);
        let log_path = log_dir.join("notifications.log");
        let old_path = log_dir.join("notifications.log.old");
        let (file, current_size) = open_append(&log_path);
        Self {
            inner: Mutex::new(LoggerInner {
                log_path,
                old_path,
                file,
                current_size,
                max_bytes: max_bytes.max(1),
            }),
        }
    }

    pub fn log_decision(
        &self,
        model_id: &str,
        fan_id: &str,
        msg_id: &str,
        src: &str,
        result: &str,
    ) {
        let ts = chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f");
        let model = clean_field(model_id);
        let fan = clean_field(fan_id);
        let msg = clean_field(msg_id);
        let source = clean_field(src);
        let outcome = clean_outcome(result);
        let line = format!(
            "[{ts}] [model={model}] [fan={fan}] [msg={msg}] [src={source}] -> {outcome}"
        );
        println!("{line}");

        let bytes = line.len() as u64 + 1;
        let mut guard = self
            .inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner());

        if guard.current_size > 0 && guard.current_size.saturating_add(bytes) > guard.max_bytes {
            if let Some(mut existing) = guard.file.take() {
                let _ = existing.flush();
            }
            let _ = fs::remove_file(&guard.old_path);
            let _ = fs::rename(&guard.log_path, &guard.old_path);
            let (next_file, next_size) = open_append(&guard.log_path);
            guard.file = next_file;
            guard.current_size = next_size;
        }

        if guard.file.is_none() {
            if let Some(parent) = guard.log_path.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let (next_file, next_size) = open_append(&guard.log_path);
            guard.file = next_file;
            guard.current_size = next_size;
        }

        if let Some(file) = guard.file.as_mut() {
            if writeln!(file, "{line}").is_ok() {
                let _ = file.flush();
                guard.current_size = guard.current_size.saturating_add(bytes);
            }
        }
    }

    pub fn log_path(&self) -> PathBuf {
        self.inner
            .lock()
            .unwrap_or_else(|poison| poison.into_inner())
            .log_path
            .clone()
    }

    pub fn read_tail_lines(&self, max_lines: usize) -> Result<String, String> {
        let limit = max_lines.clamp(1, 5_000);
        let path = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poison| poison.into_inner());
            if let Some(file) = guard.file.as_mut() {
                let _ = file.flush();
            }
            guard.log_path.clone()
        };

        if !path.exists() {
            return Ok(String::new());
        }

        let bytes = fs::read(&path).map_err(|err| format!("No se pudo leer notifications.log: {err}"))?;
        let text = String::from_utf8_lossy(&bytes);
        let lines: Vec<&str> = text.lines().collect();
        let start = lines.len().saturating_sub(limit);
        Ok(lines[start..].join("\n"))
    }
}

fn open_append(path: &PathBuf) -> (Option<File>, u64) {
    match OpenOptions::new().create(true).append(true).open(path) {
        Ok(file) => {
            let size = file.metadata().map(|m| m.len()).unwrap_or(0);
            (Some(file), size)
        }
        Err(_) => (None, 0),
    }
}

fn clean_field(raw: &str) -> String {
    let sanitized: String = raw
        .trim()
        .chars()
        .map(|ch| match ch {
            '\r' | '\n' => ' ',
            other => other,
        })
        .collect();
    if sanitized.is_empty() {
        "-".to_owned()
    } else {
        sanitized
    }
}

fn clean_outcome(raw: &str) -> String {
    raw.trim()
        .chars()
        .map(|ch| match ch {
            '\r' | '\n' => ' ',
            other => other,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let uniq = format!(
            "cf_notif_logger_{name}_{}_{}",
            std::process::id(),
            chrono::Utc::now().timestamp_nanos_opt().unwrap_or(0)
        );
        std::env::temp_dir().join(uniq)
    }

    #[test]
    fn formats_log_lines_and_rotates_to_old_when_exceeding_limit() {
        let dir = temp_dir("rotate");
        let logger = NotifLogger::with_max_bytes(dir.clone(), 200);

        logger.log_decision("m1", "f1", "100", "ws", "ENQUEUED -> TOAST_SHOWN");
        logger.log_decision("m1", "f2", "101", "poll", "DROPPED:already_seen");
        logger.log_decision("m2", "", "102", "ws", "DROPPED:fan_muted");

        let current_path = dir.join("notifications.log");
        let old_path = dir.join("notifications.log.old");
        assert!(current_path.exists());
        assert!(old_path.exists());

        let old_text = fs::read_to_string(&old_path).unwrap();
        let current_text = fs::read_to_string(&current_path).unwrap();
        assert!(old_text.contains("[model=m1] [fan=f1] [msg=100] [src=ws] -> ENQUEUED -> TOAST_SHOWN"));
        assert!(old_text.contains("[model=m1] [fan=f2] [msg=101] [src=poll] -> DROPPED:already_seen"));
        assert!(current_text.contains("[model=m2] [fan=-] [msg=102] [src=ws] -> DROPPED:fan_muted"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reads_tail_lines_and_reports_log_path() {
        let dir = temp_dir("tail");
        let logger = NotifLogger::with_max_bytes(dir.clone(), 64 * 1024);

        assert_eq!(logger.log_path(), dir.join("notifications.log"));
        for idx in 1..=6 {
            logger.log_decision("m1", "f1", &idx.to_string(), "poll", "ENQUEUED -> TOAST_SHOWN");
        }

        let tail = logger.read_tail_lines(2).expect("tail read");
        let tail_lines: Vec<&str> = tail.lines().collect();
        assert_eq!(tail_lines.len(), 2);
        assert!(tail_lines[0].contains("[msg=5]"));
        assert!(tail_lines[1].contains("[msg=6]"));

        let _ = fs::remove_dir_all(&dir);
    }
}
