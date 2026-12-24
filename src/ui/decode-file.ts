import type { PickedFile } from '../types';
import { importImageFile } from '../io/png';

function guessMime(name: string): string {
  if (name.endsWith('.png')) return 'image/png';
  if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
  if (name.endsWith('.webp')) return 'image/webp';
  if (name.endsWith('.gif')) return 'image/gif';
  return 'application/octet-stream';
}

export async function decodeFile(picked: PickedFile) {
  const lower = picked.name.toLowerCase();
  if (/\.hit(book|proj)$/.test(lower)) {
    const { openAnyProject } = await import('../io/hitbook');
    const { book, damagedPages } = openAnyProject(new Uint8Array(picked.buffer));
    return { book, warnings: damagedPages.map(({ pageId, reason }) => pageId + '：' + reason) };
  }
  if (lower.endsWith('.json')) return { json: new TextDecoder().decode(picked.buffer), warnings: [] };
  if (lower.endsWith('.psd')) {
    const { importPSD } = await import('../io/psd');
    return importPSD(picked.buffer);
  }
  if (lower.endsWith('.clip')) {
    const { importCLIP } = await import('../io/clip');
    return importCLIP(picked.buffer);
  }
  return importImageFile(picked.buffer, guessMime(lower), picked.name.replace(/\.[^.]+$/, ''));
}
