import type { PickedFile } from '../../types';

function chooseFile(accept: string): Promise<File | null> {
  return new Promise(resolve => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.style.display = 'none';
    document.body.appendChild(input);

    // Cleanup helper — removes the element regardless of outcome.
    const cleanup = (): void => {
      if (input.parentNode) {
        document.body.removeChild(input);
      }
    };

    input.addEventListener('change', () => {
      // The picker resolved via a real selection: drop the cancellation proxy so
      // it cannot fire spuriously on a later window focus.
      window.removeEventListener('focus', onWindowFocus);
      const file = input.files?.[0];
      cleanup();
      resolve(file ?? null);
    });
    input.addEventListener('cancel', () => {
      window.removeEventListener('focus', onWindowFocus);
      cleanup();
      resolve(null);
    });

    // If the user opens and then closes the picker without selecting anything,
    // no "change" event fires. We use a one-shot "focus" event on the window
    // as a proxy for "picker was dismissed". The focus event fires after the
    // native dialog closes; we defer slightly so the change event (if any) can
    // run first.
    const onWindowFocus = (): void => {
      window.removeEventListener('focus', onWindowFocus);
      // Give the change handler time to fire before concluding cancellation.
      setTimeout(() => {
        if (input.parentNode) {
          // input is still in DOM → change never fired → user cancelled.
          cleanup();
          resolve(null);
        }
      }, 300);
    };
    window.addEventListener('focus', onWindowFocus);

    input.click();
  });
}

export async function pickFile(accept: string): Promise<PickedFile | null> {
  const file = await chooseFile(accept);
  if (!file) return null;
  try { return { buffer: await file.arrayBuffer(), name: file.name }; }
  catch (err) { throw err instanceof Error ? err : new Error(String(err)); }
}

export async function pickFileHandle(accept: string) {
  const file = await chooseFile(accept);
  return file && {
    name: file.name, size: file.size,
    read: (maxBytes: number) => file.slice(0, maxBytes).arrayBuffer(),
  };
}
