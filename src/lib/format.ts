export function formatBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return "—";
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = value >= 100 || unit === 0 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

export function formatSpeed(bytesPerSecond: number | null | undefined): string {
  if (!bytesPerSecond || bytesPerSecond <= 0) return "—";
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatEta(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return "—";
  return formatEta(seconds);
}

export function formatCount(value: number | null | undefined): string {
  if (!value || value <= 0) return "—";
  if (value >= 1_000_000_000) return `${(value / 1_000_000_000).toFixed(1)}B`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
  return String(value);
}

export function formatUploadDate(yyyymmdd: string | null | undefined): string | null {
  if (!yyyymmdd || yyyymmdd.length !== 8) return null;
  const year = yyyymmdd.slice(0, 4);
  const month = yyyymmdd.slice(4, 6);
  const day = yyyymmdd.slice(6, 8);
  const date = new Date(`${year}-${month}-${day}T00:00:00`);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** YouTube style labels for the heights yt-dlp reported. */
export function heightLabel(height: number): string {
  if (height >= 4320) return "8K";
  if (height >= 2160) return "4K";
  if (height >= 1440) return "2K";
  return `${height}p`;
}

const PREFERRED_HEIGHTS = [2160, 1440, 1080, 720, 480, 360, 240, 144];

function heightHint(height: number): string {
  if (height >= 4320) return "8K · huge file";
  if (height >= 2160) return "4K · very large file";
  if (height >= 1440) return "large file";
  if (height >= 1080) return "Full HD";
  if (height >= 720) return "HD";
  if (height >= 480) return "SD";
  return "small file";
}

/** Keep the familiar ladder, but never invent a quality the video lacks. */
export function qualityOptions(heights: number[]): { value: string; label: string; hint: string }[] {
  if (!heights.length) {
    return [{ value: "best", label: "Best available", hint: "Whatever the site offers" }];
  }
  const keep = PREFERRED_HEIGHTS.filter((h) => heights.some((available) => available === h));
  const extra = heights.filter((h) => !PREFERRED_HEIGHTS.includes(h)).slice(0, 2);
  const ladder = [...keep, ...extra].sort((a, b) => b - a);

  return ladder.map((height) => ({
    value: String(height),
    label: heightLabel(height),
    hint: heightHint(height),
  }));
}

export function defaultHeight(heights: number[]): string {
  if (!heights.length) return "best";
  const full = heights.filter((h) => h <= 1080).sort((a, b) => b - a)[0];
  return String(full ?? heights[0]);
}

/** "Today" / "Yesterday" / "3 days ago" / a date — for the library table. */
export function formatAdded(timestamp: number): string {
  const date = new Date(timestamp);
  const startOfDay = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((startOfDay(new Date()) - startOfDay(date)) / 86_400_000);
  if (days <= 0) return "Today";
  if (days === 1) return "Yesterday";
  if (days < 7) return `${days} days ago`;
  return date.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
  });
}
/** "3 days ago" style label for an approximate upload timestamp (unix seconds). */
export function formatAgo(unixSeconds: number | null | undefined): string | null {
  if (!unixSeconds) return null;
  const seconds = Math.floor(Date.now() / 1000 - unixSeconds);
  if (seconds < 0) return "today";
  const days = Math.floor(seconds / 86400);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;
  if (days < 30) {
    const weeks = Math.floor(days / 7);
    return `${weeks} week${weeks === 1 ? "" : "s"} ago`;
  }
  if (days < 365) {
    const months = Math.floor(days / 30);
    return `${months} month${months === 1 ? "" : "s"} ago`;
  }
  const years = Math.floor(days / 365);
  return `${years} year${years === 1 ? "" : "s"} ago`;
}
/**
 * A title without the " [<video id>]" that downloaded file names carry
 * ("Song [p00EF6_b5pI]" → "Song"). Only an 11-character YouTube id in brackets at the
 * very end is removed. Mirrors `clean_title` in src-tauri/src/commands.rs.
 */
export function cleanTitle(title: string): string {
  const cleaned = title.replace(/\s+\[[A-Za-z0-9_-]{11}\]\s*$/, "").trim();
  return cleaned || title.trim();
}

/**
 * The format to show on badges: the file's real extension (FLAC, M4A, WAV, MKV, …) for
 * known media types, else the library mode (MP3 / MP4).
 */
export function formatLabel(path: string | null | undefined, mode: string): string {
  const ext = (path ?? "").split(/[\\/]/).pop()?.match(/\.([a-z0-9]{2,4})$/i)?.[1]?.toLowerCase();
  const known = ["mp3", "mp4", "m4a", "flac", "wav", "ogg", "opus", "aac", "wma", "mkv", "webm", "mov", "avi", "m4v"];
  return (ext && known.includes(ext) ? ext : mode).toUpperCase();
}
