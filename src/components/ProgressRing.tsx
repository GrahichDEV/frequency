/** Circular download progress: a grey track that fills solid white. */
export function ProgressRing({
  percent,
  size = 34,
  stroke = 3,
}: {
  percent: number | null;
  size?: number;
  stroke?: number;
}) {
  const radius = (36 - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const determinate = percent !== null && Number.isFinite(percent);
  const value = determinate ? Math.min(1, Math.max(0, (percent as number) / 100)) : 0;

  return (
    <span
      className={`ring ${determinate ? "" : "is-indeterminate"}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <svg viewBox="0 0 36 36">
        <circle className="ring-track" cx="18" cy="18" r={radius} strokeWidth={stroke} />
        <circle
          className="ring-fill"
          cx="18"
          cy="18"
          r={radius}
          strokeWidth={stroke}
          style={{
            strokeDasharray: circumference,
            strokeDashoffset: circumference * (1 - value),
          }}
        />
      </svg>
    </span>
  );
}
