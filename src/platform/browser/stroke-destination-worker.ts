export {};

self.onmessage = ({ data }: MessageEvent<{ gen: number; byteLength: number }>) => {
  const { gen, byteLength } = data;
  const buffer = new ArrayBuffer(byteLength);
  const bytes = new Uint8Array(buffer);
  // Writing to each page commits the backing memory before the stroke needs it.
  for (let offset = 0; offset < byteLength; offset += 4096) bytes[offset] = 1;
  self.postMessage({ gen, buffer }, { transfer: [buffer] });
};
