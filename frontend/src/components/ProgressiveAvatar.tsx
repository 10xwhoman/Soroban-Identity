import React, { useEffect, useState } from 'react';
import { AVATAR_FADE_MS, AVATAR_FALLBACK_TIMEOUT_MS, avatarHue, initialsFromDid } from '../utils/avatar';

interface Props {
  did: string;
  /** Full-resolution image URL (for example an IPFS gateway URL). */
  src?: string | null;
  /** Small blurred placeholder, such as a base64 data URL, shown until the full image loads. */
  placeholder?: string | null;
  size?: number;
}

/**
 * Avatar that shows a placeholder at once, fades in the full image, and falls back to
 * initials if the image fails or takes more than AVATAR_FALLBACK_TIMEOUT_MS.
 * The box has a fixed size, so swapping images does not move the layout (CLS 0).
 */
export const ProgressiveAvatar: React.FC<Props> = ({ did, src, placeholder, size = 48 }) => {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(!src);

  useEffect(() => {
    setLoaded(false);
    setFailed(!src);
    if (!src) return;
    const img = new Image();
    const timer = setTimeout(() => setFailed(true), AVATAR_FALLBACK_TIMEOUT_MS);
    img.onload = () => {
      clearTimeout(timer);
      setLoaded(true);
    };
    img.onerror = () => {
      clearTimeout(timer);
      setFailed(true);
    };
    img.src = src;
    return () => {
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
    };
  }, [src]);

  const box: React.CSSProperties = {
    width: size,
    height: size,
    borderRadius: '50%',
    overflow: 'hidden',
    position: 'relative',
    flexShrink: 0,
  };

  if (failed) {
    const hue = avatarHue(did);
    return (
      <div role="img" aria-label={`Avatar for ${did}`} style={{ ...box, background: `hsl(${hue} 55% 42%)`, color: '#fff', display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 600, fontSize: size * 0.36 }}>
        {initialsFromDid(did)}
      </div>
    );
  }

  return (
    <div role="img" aria-label={`Avatar for ${did}`} style={box}>
      {placeholder && (
        <img
          src={placeholder}
          alt=""
          aria-hidden="true"
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'cover', filter: 'blur(8px)', transform: 'scale(1.1)' }}
        />
      )}
      {src && (
        <img
          src={src}
          alt=""
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            objectFit: 'cover',
            opacity: loaded ? 1 : 0,
            transition: `opacity ${AVATAR_FADE_MS}ms ease-in-out`,
          }}
        />
      )}
    </div>
  );
};

export default ProgressiveAvatar;
