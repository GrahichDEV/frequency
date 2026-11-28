import { useEffect, useState } from "react";

/** Round artist picture, with an initials fallback when none is known yet. */
export function ArtistAvatar({
  name,
  avatar,
  size = 40,
}: {
  name: string;
  avatar: string | null;
  size?: number;
}) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [avatar]);

  if (avatar && !failed) {
    return (
      <img
        className="artist-avatar"
        src={avatar}
        width={size}
        height={size}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        style={{ width: size, height: size }}
        onError={() => setFailed(true)}
      />
    );
  }

  const initials = name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0]?.toUpperCase() ?? "")
    .join("");
  const hue = [...name].reduce((total, char) => total + char.charCodeAt(0), 0) % 360;

  return (
    <span
      className="artist-avatar artist-avatar-fallback"
      style={{
        width: size,
        height: size,
        background: `hsl(${hue} 42% 24%)`,
        fontSize: Math.round(size * 0.36),
      }}
      aria-hidden="true"
    >
      {initials || "?"}
    </span>
  );
}
