import type { LiveScanEvent } from '../types/qa';
import { auth } from './firebase';

async function getIdTokenOrThrow(): Promise<string> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('You must be signed in to perform this action.');
  }
  return user.getIdToken();
}

export async function apiFetchJson<T>(url: string, options: RequestInit = {}): Promise<T> {
  const token = await getIdTokenOrThrow();
  const headers = new Headers(options.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  if (options.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const response = await fetch(url, { ...options, headers });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try {
      const errData = (await response.json()) as { error?: string };
      if (errData.error) message = errData.error;
    } catch {
      // ignore non-json error
    }
    throw new Error(message);
  }
  return response.json() as Promise<T>;
}

export async function apiFetchBlob(url: string): Promise<Blob> {
  const token = await getIdTokenOrThrow();
  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!response.ok) {
    let message = `Download failed (${response.status})`;
    try {
      const errData = (await response.json()) as { error?: string };
      if (errData.error) message = errData.error;
    } catch {
      // ignore
    }
    throw new Error(message);
  }
  return response.blob();
}

export async function triggerAuthenticatedDownload(url: string, filename: string): Promise<void> {
  const blob = await apiFetchBlob(url);
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(objectUrl), 10_000);
}

export async function subscribeScanSseStream(
  scanId: string,
  onEvent: (ev: LiveScanEvent) => void,
  onError: (err: Error) => void,
): Promise<() => void> {
  const controller = new AbortController();

  (async () => {
    try {
      const token = await getIdTokenOrThrow();
      const response = await fetch(`/api/scans/${encodeURIComponent(scanId)}/events`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        throw new Error(`Unable to attach live scan stream (${response.status})`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parts = buffer.split('\n\n');
        buffer = parts.pop() || '';
        for (const chunk of parts) {
          const lines = chunk.split('\n');
          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const raw = line.slice('data: '.length).trim();
              if (raw) {
                try {
                  onEvent(JSON.parse(raw) as LiveScanEvent);
                } catch {
                  // Ignore malformed event chunk
                }
              }
            }
          }
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        onError(err instanceof Error ? err : new Error(String(err)));
      }
    }
  })();

  return () => controller.abort();
}
