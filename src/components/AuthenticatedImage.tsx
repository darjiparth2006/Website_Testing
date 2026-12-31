import React, { useEffect, useState } from 'react';
import { ImageOff } from 'lucide-react';
import { apiFetchBlob } from '../lib/apiClient';

interface AuthenticatedImageProps {
  scanId: string;
  fileName: string;
  alt: string;
  className?: string;
}

export const AuthenticatedImage: React.FC<AuthenticatedImageProps> = ({
  scanId,
  fileName,
  alt,
  className = 'w-full h-44 object-cover rounded-lg',
}) => {
  const [srcUrl, setSrcUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let active = true;
    let createdUrl: string | null = null;
    setFailed(false);
    setSrcUrl(null);

    apiFetchBlob(`/api/evidence/${encodeURIComponent(scanId)}/${encodeURIComponent(fileName)}`)
      .then((blob) => {
        if (!active) return;
        createdUrl = URL.createObjectURL(blob);
        setSrcUrl(createdUrl);
      })
      .catch(() => {
        if (active) setFailed(true);
      });

    return () => {
      active = false;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [scanId, fileName]);

  if (failed) {
    return (
      <div
        className={`${className} bg-slate-950 border border-slate-800 flex flex-col items-center justify-center gap-2 text-slate-500 p-4`}
      >
        <ImageOff className="w-5 h-5" />
        <span className="text-xs text-center truncate max-w-full">{alt}</span>
      </div>
    );
  }

  if (!srcUrl) {
    return <div className={`${className} bg-slate-900/80 border border-slate-800 animate-pulse`} />;
  }

  return (
    <img
      src={srcUrl}
      alt={alt}
      referrerPolicy="no-referrer"
      className={className}
      onError={() => setFailed(true)}
    />
  );
};
