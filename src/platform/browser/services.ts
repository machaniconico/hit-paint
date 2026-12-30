import type { BlobPayload } from '../../types';

/**
 * Trigger a browser download of `blob` with the given `filename`.
 * Creates a temporary object URL, simulates an <a download> click, then
 * immediately revokes the URL to avoid memory leaks.
 */
export function downloadBlob(blob: BlobPayload, filename: string): void {
  const url = URL.createObjectURL(blob as Blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    // Append, click, then remove — some browsers require the element to be
    // in the DOM for the click to trigger a download.
    a.style.display = 'none';
    document.body.appendChild(a);
    try {
      a.click();
    } finally {
      a.remove();
    }
  } finally {
    // Always revoke, even if click throws.
    URL.revokeObjectURL(url);
  }
}

export function downloadBytes(bytes: Uint8Array, type: string, filename: string): void {
  downloadBlob(new Blob([new Uint8Array(bytes)], { type }), filename);
}

export function downloadText(text: string, type: string, filename: string): void {
  downloadBlob(new Blob([text], { type }), filename);
}
