import { proofMetadata } from '../color/soft-proof-settings';
import { checkLayerTextOptions } from './text-data';
/**
 * `.hitbook` ZIP64 container codec (v3) with 256×256 content-addressed SHA-256 tiles,
 * v1/v2 backward-compatible opening, damaged-page isolation, and >4 GiB ZIP64 headers.
 */
import {
  ContentAddressedTileStore,
  L2_TILE_SIZE,
  sha256Hex,
  type TiledLayerImage,
} from '../core/tile-store';
import type { Layer, PaintBook, PaintDocument, Selection } from '../types';
import { deserializePaintBook, isValidPageSize, validatePage } from './book';
import { deserializeProject } from './project';
import { crc32, decodeTilePng, deflateRaw, encodeTilePng, inflateExact, type TileLayout } from './hitbook-codecs';

export { crc32 } from './hitbook-codecs';

export type HitbookCodec = 'raw/STORE' | 'raw/Deflate' | 'png/STORE';

export interface HitbookManifest {
  readonly version: 3;
  readonly id: string;
  readonly name: string;
  readonly revision: number;
  readonly activePageId: string;
  readonly codec: HitbookCodec;
  readonly encodedTiles?: true;
  readonly tileSize: number;
  readonly pageIds: readonly string[];
  readonly hasExtensions?: {
    hiddenFrames?: boolean;
    audio?: boolean;
    scene3d?: boolean;
  };
}

export interface HitbookLayerRecord extends Omit<Layer, 'pixels' | 'mask'> {
  readonly pixelTiles?: TiledLayerImage;
  readonly maskTiles?: TiledLayerImage;
}

export interface HitbookPageRecord {
  readonly softProofSettings?: PaintDocument['softProofSettings'];
  readonly id: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly dpi: number;
  readonly activeLayerId: string | null;
  readonly layers: readonly HitbookLayerRecord[];
  readonly selectionTiles?: TiledLayerImage;
  readonly savedSelections?: readonly { id: string; name: string; selectionTiles: TiledLayerImage }[];
}

export interface DamagedPageReport {
  readonly pageId: string;
  readonly reason: string;
  readonly missingOrCorruptChunks: readonly string[];
}

export interface HitbookDeserializeResult {
  readonly book: PaintBook;
  readonly manifest: HitbookManifest;
  readonly damagedPages: readonly DamagedPageReport[];
  readonly uniqueChunkCount: number;
}

// ---------------------------------------------------------------------------
// CRC-32 (IEEE 802.3)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// ZIP64 Writer / Reader (STORE and DEFLATE, full ZIP64 EOCD & extra fields)
// ---------------------------------------------------------------------------

export interface ZipEntryInput {
  readonly name: string;
  readonly data: Uint8Array;
  readonly method?: 0 | 8;
}

export interface ZipEntryOutput {
  readonly name: string;
  readonly data: Uint8Array;
  readonly method: 0 | 8;
  readonly crc32: number;
  readonly uncompressedSize: bigint;
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_EOCD = 0x06054b50;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/**
 * Write a ZIP64 archive. Entries default to STORE.
 * Always emits ZIP64 End of Central Directory + Locator so readers handle >4 GiB archives.
 */
export function writeZip64(entries: readonly ZipEntryInput[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0n;

  for (const entry of entries) {
    const nameBytes = textEncoder.encode(entry.name);
    const method = entry.method ?? 0;
    const data = method === 8 ? deflateRaw(entry.data) : entry.data;
    const crc = crc32(entry.data);
    const size = BigInt(entry.data.byteLength);
    const compressedSize = BigInt(data.byteLength);

    // Local file header (30 + nameLen + 20-byte ZIP64 extra)
    const zip64Extra = new Uint8Array(20);
    const zv = new DataView(zip64Extra.buffer);
    zv.setUint16(0, 0x0001, true); // ZIP64 tag
    zv.setUint16(2, 16, true); // payload size (uncompressed + compressed 64-bit)
    zv.setBigUint64(4, size, true);
    zv.setBigUint64(12, compressedSize, true);

    const local = new Uint8Array(30 + nameBytes.length + zip64Extra.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, SIG_LOCAL, true);
    lv.setUint16(4, 45, true); // version needed 4.5 (ZIP64)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true);
    lv.setUint16(10, 0, true);
    lv.setUint16(12, 0, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, 0xffffffff, true); // use ZIP64 extra
    lv.setUint32(22, 0xffffffff, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, zip64Extra.length, true);
    local.set(nameBytes, 30);
    local.set(zip64Extra, 30 + nameBytes.length);

    localParts.push(local, data);

    // Central directory header (46 + nameLen + 28-byte ZIP64 extra)
    const cdExtra = new Uint8Array(28);
    const cv64 = new DataView(cdExtra.buffer);
    cv64.setUint16(0, 0x0001, true);
    cv64.setUint16(2, 24, true);
    cv64.setBigUint64(4, size, true);
    cv64.setBigUint64(12, compressedSize, true);
    cv64.setBigUint64(20, offset, true);

    const cd = new Uint8Array(46 + nameBytes.length + cdExtra.length);
    const cv = new DataView(cd.buffer);
    cv.setUint32(0, SIG_CENTRAL, true);
    cv.setUint16(4, 45, true);
    cv.setUint16(6, 45, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, 0xffffffff, true);
    cv.setUint32(24, 0xffffffff, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, cdExtra.length, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, 0xffffffff, true); // offset in ZIP64 extra
    cd.set(nameBytes, 46);
    cd.set(cdExtra, 46 + nameBytes.length);
    centralParts.push(cd);

    offset += BigInt(local.byteLength) + compressedSize;
  }

  const cdOffset = offset;
  let cdSize = 0n;
  for (const p of centralParts) cdSize += BigInt(p.byteLength);

  // ZIP64 EOCD (56 bytes)
  const zip64EocdOffset = cdOffset + cdSize;
  const zip64Eocd = new Uint8Array(56);
  const z64 = new DataView(zip64Eocd.buffer);
  z64.setUint32(0, SIG_ZIP64_EOCD, true);
  z64.setBigUint64(4, 44n, true);
  z64.setUint16(12, 45, true);
  z64.setUint16(14, 45, true);
  z64.setUint32(16, 0, true);
  z64.setUint32(20, 0, true);
  z64.setBigUint64(24, BigInt(entries.length), true);
  z64.setBigUint64(32, BigInt(entries.length), true);
  z64.setBigUint64(40, cdSize, true);
  z64.setBigUint64(48, cdOffset, true);

  // ZIP64 EOCD Locator (20 bytes)
  const locator = new Uint8Array(20);
  const loc = new DataView(locator.buffer);
  loc.setUint32(0, SIG_ZIP64_LOCATOR, true);
  loc.setUint32(4, 0, true);
  loc.setBigUint64(8, zip64EocdOffset, true);
  loc.setUint32(16, 1, true);

  // Standard EOCD (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, SIG_EOCD, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, Math.min(entries.length, 0xffff), true);
  ev.setUint16(10, Math.min(entries.length, 0xffff), true);
  ev.setUint32(12, cdSize > 0xffffffffn ? 0xffffffff : Number(cdSize), true);
  ev.setUint32(16, cdOffset > 0xffffffffn ? 0xffffffff : Number(cdOffset), true);
  ev.setUint16(20, 0, true);

  const totalBytes = Number(zip64EocdOffset) + 56 + 20 + 22;
  const out = new Uint8Array(totalBytes);
  let cursor = 0;
  for (const part of [...localParts, ...centralParts, zip64Eocd, locator, eocd]) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  return out;
}

/**
 * Parse a ZIP / ZIP64 archive with strict bounds, duplicate-path, and CRC-32 checks.
 */
export function readZip64(archive: Uint8Array, onCorruptEntry?: (name: string) => void): Map<string, ZipEntryOutput> {
  if (archive.byteLength < 22) {
    throw new Error('ZIP64_TRUNCATED: archive smaller than EOCD');
  }
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);

  // Locate EOCD scanning backwards up to 64 KiB
  let eocdPos = -1;
  const minPos = Math.max(0, archive.byteLength - 65557);
  for (let p = archive.byteLength - 22; p >= minPos; p -= 1) {
    if (view.getUint32(p, true) === SIG_EOCD) {
      eocdPos = p;
      break;
    }
  }
  if (eocdPos < 0) {
    throw new Error('ZIP64_CORRUPT_EOCD: end of central directory signature not found');
  }

  let entryCount = BigInt(view.getUint16(eocdPos + 10, true));
  let cdSize = BigInt(view.getUint32(eocdPos + 12, true));
  let cdOffset = BigInt(view.getUint32(eocdPos + 16, true));

  // Check for ZIP64 locator right before EOCD
  if (eocdPos >= 20 && view.getUint32(eocdPos - 20, true) === SIG_ZIP64_LOCATOR) {
    const z64Offset = Number(view.getBigUint64(eocdPos - 12, true));
    if (z64Offset < 0 || z64Offset + 56 > archive.byteLength || view.getUint32(z64Offset, true) !== SIG_ZIP64_EOCD) {
      throw new Error('ZIP64_CORRUPT_LOCATOR: invalid ZIP64 EOCD offset');
    }
    entryCount = view.getBigUint64(z64Offset + 32, true);
    cdSize = view.getBigUint64(z64Offset + 40, true);
    cdOffset = view.getBigUint64(z64Offset + 48, true);
  }

  const cdStart = Number(cdOffset);
  const cdEnd = cdStart + Number(cdSize);
  if (cdStart < 0 || cdEnd > archive.byteLength || cdEnd < cdStart) {
    throw new Error('ZIP64_TRUNCATED_CD: central directory out of bounds');
  }

  const results = new Map<string, ZipEntryOutput>();
  const names = new Set<string>();
  let pos = cdStart;
  for (let i = 0n; i < entryCount; i += 1n) {
    if (pos + 46 > cdEnd || view.getUint32(pos, true) !== SIG_CENTRAL) {
      throw new Error('ZIP64_CORRUPT_CD_ENTRY: invalid central directory header');
    }
    const method = view.getUint16(pos + 10, true);
    const expectedCrc = view.getUint32(pos + 16, true);
    let compSize = BigInt(view.getUint32(pos + 20, true));
    let uncompSize = BigInt(view.getUint32(pos + 24, true));
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    let localOffset = BigInt(view.getUint32(pos + 42, true));

    const name = textDecoder.decode(archive.subarray(pos + 46, pos + 46 + nameLen));
    if (names.has(name)) {
      throw new Error(`ZIP64_DUPLICATE_PATH: duplicate entry ${name}`);
    }

    names.add(name);

    // Parse ZIP64 extra fields if present
    let exPos = pos + 46 + nameLen;
    const exEnd = exPos + extraLen;
    if (exEnd + commentLen > cdEnd) throw new Error('ZIP64_INVALID_LENGTH: central entry out of bounds');
    while (exPos + 4 <= exEnd) {
      const tag = view.getUint16(exPos, true);
      const len = view.getUint16(exPos + 2, true);
      if (exPos + len + 4 > exEnd) throw new Error('ZIP64_INVALID_LENGTH: extra field out of bounds');
      if (tag === 0x0001) {
        let fPos = exPos + 4;
        if (uncompSize === 0xffffffffn && fPos + 8 <= exPos + 4 + len) {
          uncompSize = view.getBigUint64(fPos, true);
          fPos += 8;
        }
        if (compSize === 0xffffffffn && fPos + 8 <= exPos + 4 + len) {
          compSize = view.getBigUint64(fPos, true);
          fPos += 8;
        }
        if (localOffset === 0xffffffffn && fPos + 8 <= exPos + 4 + len) {
          localOffset = view.getBigUint64(fPos, true);
        }
      }
      exPos += 4 + len;
    }

    pos = exEnd + commentLen;
    try {
      if (method !== 0 && method !== 8) {
        throw new Error(`ZIP64_UNSUPPORTED_CODEC: unsupported compression method ${method}`);
      }
      const locStart = Number(localOffset);
      if (locStart < 0 || locStart + 30 > archive.byteLength || view.getUint32(locStart, true) !== SIG_LOCAL) {
        throw new Error(`ZIP64_CORRUPT_LOCAL: invalid local header for ${name}`);
      }
      const locNameLen = view.getUint16(locStart + 26, true);
      const locExtraLen = view.getUint16(locStart + 28, true);
      const dataStart = locStart + 30 + locNameLen + locExtraLen;
      const dataEnd = dataStart + Number(compSize);
      if (dataEnd > cdStart || dataStart > dataEnd || view.getUint16(locStart + 8, true) !== method
        || (method === 0 && compSize !== uncompSize)) {
        throw new Error('ZIP64_INVALID_LENGTH: corrupt data bounds for ' + name);
      }
      const payload = archive.subarray(dataStart, dataEnd);
      const data = method === 8 ? inflateExact(payload, Number(uncompSize), true) : payload.slice();
      const actualCrc = crc32(data);
      if (actualCrc !== expectedCrc) throw new Error('ZIP64_CRC_MISMATCH: CRC mismatch for ' + name);
      results.set(name, { name, data, method, crc32: actualCrc, uncompressedSize: uncompSize });
    } catch (error) {
      if (!onCorruptEntry || !(name.startsWith('chunks/') || name.startsWith('pages/'))) throw error;
      onCorruptEntry(name);
    }
  }

  return results;
}

// ---------------------------------------------------------------------------
// `.hitbook` v3 Serialization / Deserialization
// ---------------------------------------------------------------------------

export interface SerializeHitbookOptions {
  revision?: number;
  codec?: HitbookCodec;
  hasExtensions?: HitbookManifest['hasExtensions'];
}

export function serializeHitbook(
  book: PaintBook,
  options: SerializeHitbookOptions = {},
): { archive: Uint8Array; manifest: HitbookManifest; uniqueChunkCount: number } {
  book.pages.forEach(checkLayerTextOptions);
  const codec = options.codec ?? 'raw/STORE';
  if (codec !== 'raw/STORE' && codec !== 'raw/Deflate' && codec !== 'png/STORE') {
    throw new Error(`HITBOOK_UNSUPPORTED_CODEC: ${String(codec)}`);
  }

  const tileStore = new ContentAddressedTileStore();
  const pageEntries: ZipEntryInput[] = [];
  const layouts = new Map<string, TileLayout>();
  function recordLayouts(image?: TiledLayerImage): void {
    if (codec !== 'png/STORE' || !image) return;
    for (const { hash, tx, ty } of image.tiles) {
      if (layouts.has(hash)) continue;
      layouts.set(hash, {
        width: Math.min(image.tileSize, image.width - tx * image.tileSize),
        height: Math.min(image.tileSize, image.height - ty * image.tileSize),
        channels: image.channels,
      });
    }
  }

  function tileSelection({ mask, width, height }: Selection) {
    const image = tileStore.ingestImage(mask, width, height, 1, L2_TILE_SIZE);
    recordLayouts(image);
    return image;
  }

  for (const page of book.pages) {
    const layers: HitbookLayerRecord[] = page.layers.map((layer) => {
      const { pixels, mask, ...meta } = layer;
      const record: HitbookLayerRecord = {
        ...meta,
        ...(pixels ? { pixelTiles: tileStore.ingestImage(pixels, page.width, page.height, 4, L2_TILE_SIZE) } : {}),
        ...(mask ? { maskTiles: tileStore.ingestImage(mask, page.width, page.height, 1, L2_TILE_SIZE) } : {}),
      };
      recordLayouts(record.pixelTiles);
      recordLayouts(record.maskTiles);
      return record;
    });

    const pageRecord: HitbookPageRecord = {
      id: page.id,
      name: page.name,
      width: page.width,
      height: page.height,
      dpi: page.dpi,
      activeLayerId: page.activeLayerId,
      layers,
      ...(page.selection ? { selectionTiles: tileSelection(page.selection) } : {}),
      savedSelections: page.savedSelections?.map(channel => ({
        id: channel.id, name: channel.name, selectionTiles: tileSelection(channel),
      })),
      ...proofMetadata(page.softProofSettings),
    };

    pageEntries.push({
      name: `pages/${page.id}.json`,
      data: textEncoder.encode(JSON.stringify(pageRecord)),
    });
  }

  const chunkEntries: ZipEntryInput[] = [];
  for (const [hash, bytes] of tileStore.entries()) {
    const name = 'chunks/' + hash;
    const layout = layouts.get(hash);
    if (layout) chunkEntries.push({ name, data: encodeTilePng(bytes, layout) });
    else chunkEntries.push({ name, data: bytes, ...(codec === 'raw/Deflate' ? { method: 8 } as const : {}) });
  }

  const manifest: HitbookManifest = {
    version: 3,
    id: book.id,
    name: book.name,
    revision: options.revision ?? 1,
    activePageId: book.activePageId,
    codec,
    ...(codec !== 'raw/STORE' ? { encodedTiles: true } as const : {}),
    tileSize: L2_TILE_SIZE,
    pageIds: book.pages.map((p) => p.id),
    ...(options.hasExtensions ? { hasExtensions: options.hasExtensions } : {}),
  };

  // Atomic ordering: chunks -> pages -> manifest
  const archive = writeZip64([
    ...chunkEntries,
    ...pageEntries,
    { name: 'manifest.json', data: textEncoder.encode(JSON.stringify(manifest)) },
  ]);

  return { archive, manifest, uniqueChunkCount: chunkEntries.length };
}

function isExtendedAdjustment(adjustment: Layer['adjustment']): boolean {
  if (adjustment?.type === 'tone-curve') {
    return adjustment.curvePoints === undefined || (Array.isArray(adjustment.curvePoints)
      && adjustment.curvePoints.every((point) => Array.isArray(point) && point.length === 2 && point.every(Number.isFinite)));
  }
  if (adjustment?.type === 'gradient-map') {
    return adjustment.gradientStops === undefined || (Array.isArray(adjustment.gradientStops)
      && adjustment.gradientStops.every((stop) => stop && [stop.pos, stop.r, stop.g, stop.b].every(Number.isFinite)));
  }
  return false;
}

function isEncodedPng(path: string, entry: ZipEntryOutput): boolean {
  if (!path.startsWith('chunks/')) return false;
  try { return sha256Hex(decodeTilePng(entry.data)) === path.slice('chunks/'.length); } catch { return false; }
}

export function deserializeHitbook(archive: Uint8Array): HitbookDeserializeResult {
  const corruptChunks = new Set<string>();
  const corruptDescriptors = new Set<string>();
  const entries = readZip64(archive, (name) => {
    if (name.startsWith('chunks/')) corruptChunks.add(name.slice('chunks/'.length));
    else corruptDescriptors.add(name);
  });
  const manifestEntry = entries.get('manifest.json');
  if (!manifestEntry) {
    throw new Error('HITBOOK_MISSING_MANIFEST: manifest.json not found');
  }
  const manifest = JSON.parse(textDecoder.decode(manifestEntry.data)) as HitbookManifest;
  if (manifest.version !== 3) {
    throw new Error(`HITBOOK_UNSUPPORTED_VERSION: ${String(manifest.version)}`);
  }
  if (manifest.codec !== 'raw/STORE' && manifest.codec !== 'raw/Deflate' && manifest.codec !== 'png/STORE') {
    throw new Error(`HITBOOK_UNKNOWN_CODEC: ${String(manifest.codec)}`);
  }

  if (!Array.isArray(manifest.pageIds) || manifest.pageIds.some((id) => typeof id !== 'string' || !id)
    || new Set(manifest.pageIds).size !== manifest.pageIds.length
    || typeof manifest.id !== 'string' || typeof manifest.name !== 'string'
    || (manifest.encodedTiles !== undefined && manifest.encodedTiles !== true)) {
    throw new Error('Invalid .hitbook manifest');
  }

  const png = manifest.codec === 'png/STORE';
  const deflate = manifest.codec === 'raw/Deflate';
  // Old writers emitted one all-STORE archive even under the compressed labels.
  let legacy = manifest.encodedTiles === undefined && (png || deflate);
  if (legacy) {
    for (const [path, entry] of entries) {
      if (entry.method !== 0 || (png && isEncodedPng(path, entry))) {
        legacy = false;
        break;
      }
    }
  }
  const tileStore = new ContentAddressedTileStore();
  let uniqueChunkCount = 0;

  for (const [path, entry] of entries) {
    if (!path.startsWith('chunks/')) continue;
    const expectedHash = path.slice('chunks/'.length);
    try {
      if (!legacy && entry.method !== (deflate ? 8 : 0)) throw new Error('Invalid tile ZIP method');
      const bytes = png && !legacy ? decodeTilePng(entry.data) : entry.data;
      if (!tileStore.putVerified(expectedHash, bytes)) throw new Error('Tile SHA-256 mismatch');
      uniqueChunkCount += 1;
    } catch {
      corruptChunks.add(expectedHash);
    }
  }

  const pages: PaintDocument[] = [];
  const damagedPages: DamagedPageReport[] = [];

  for (const pageId of manifest.pageIds) {
    const descriptor = 'pages/' + pageId + '.json';
    const pageEntry = entries.get(descriptor);
    if (!pageEntry) {
      damagedPages.push({
        pageId, reason: corruptDescriptors.has(descriptor) ? 'corrupt page descriptor' : 'missing page descriptor',
        missingOrCorruptChunks: [],
      });
      continue;
    }

    try {
      const record = JSON.parse(textDecoder.decode(pageEntry.data)) as HitbookPageRecord;
      if (!record || record.id !== pageId || typeof record.name !== 'string'
        || !isValidPageSize(record.width, record.height) || !Array.isArray(record.layers)) {
        throw new Error('Invalid page descriptor');
      }
      const reassemble = (image: TiledLayerImage, channels: 1 | 4) => {
        if (image.width !== record.width || image.height !== record.height || image.channels !== channels
          || image.tileSize !== L2_TILE_SIZE || !Array.isArray(image.tiles)
          || image.tiles.some(({ tx, ty, hash }) => !Number.isInteger(tx) || !Number.isInteger(ty)
            || tx < 0 || ty < 0 || tx * L2_TILE_SIZE >= image.width || ty * L2_TILE_SIZE >= image.height
            || typeof hash !== 'string')) throw new Error('Invalid tile layout');
        return tileStore.reassembleImage(image);
      };
      const missingForPage = new Set<string>();
      const layers: Layer[] = [];

      for (const lr of record.layers) {
        const { pixelTiles, maskTiles, ...meta } = lr;
        let pixels: Uint8ClampedArray | undefined;
        let mask: Uint8ClampedArray | undefined;

        if (pixelTiles) {
          const res = reassemble(pixelTiles, 4);
          pixels = res.pixels;
          for (const h of res.missingHashes) missingForPage.add(h);
        }
        if (maskTiles) {
          const res = reassemble(maskTiles, 1);
          mask = res.pixels;
          for (const h of res.missingHashes) missingForPage.add(h);
        }

        layers.push({ ...meta, ...(pixels ? { pixels } : {}), ...(mask ? { mask } : {}) });
      }

      const readSelection = (image: TiledLayerImage) => {
        const res = reassemble(image, 1);
        for (const h of res.missingHashes) missingForPage.add(h);
        return { mask: res.pixels, width: image.width, height: image.height };
      };
      const selection = record.selectionTiles ? readSelection(record.selectionTiles) : null;
      const savedSelections = record.savedSelections?.map(({ id, name, selectionTiles }) => ({
        id, name, ...readSelection(selectionTiles),
      }));

      if (missingForPage.size > 0) {
        const bad = [...missingForPage];
        const hasCorrupt = bad.some((h) => corruptChunks.has(h));
        damagedPages.push({
          pageId,
          reason: hasCorrupt ? 'corrupt chunk SHA-256 mismatch' : 'missing tile chunk',
          missingOrCorruptChunks: bad,
        });
        continue;
      }

      const page: PaintDocument = {
        id: record.id,
        name: record.name,
        width: record.width,
        height: record.height,
        dpi: record.dpi,
        layers,
        activeLayerId: record.activeLayerId,
        selection,
        ...(savedSelections && { savedSelections }),
        ...proofMetadata(record.softProofSettings),
      };
      validatePage(page, 'v2', isExtendedAdjustment);
      pages.push(page);
    } catch (error) {
      damagedPages.push({
        pageId,
        reason: error instanceof Error ? error.message : 'Invalid page',
        missingOrCorruptChunks: [],
      });
    }
  }

  const activePageId = pages.some((p) => p.id === manifest.activePageId)
    ? manifest.activePageId
    : (pages[0]?.id ?? manifest.activePageId);

  return {
    book: {
      version: 2,
      id: manifest.id,
      name: manifest.name,
      pages,
      activePageId,
    },
    manifest,
    damagedPages,
    uniqueChunkCount,
  };
}

/**
 * Unified "Open" entry point for v1 single-page JSON, v2 multi-page JSON, and v3 `.hitbook` ZIP64.
 * Never mutates the input bytes or string.
 */
export function openAnyProject(input: string | Uint8Array): {
  format: 'v1-json' | 'v2-json' | 'v3-hitbook';
  book: PaintBook;
  damagedPages: readonly DamagedPageReport[];
} {
  if (input instanceof Uint8Array) {
    // Check ZIP magic 'PK\x03\x04'
    if (input.byteLength >= 4 && input[0] === 0x50 && input[1] === 0x4b && input[2] === 0x03 && input[3] === 0x04) {
      const res = deserializeHitbook(input);
      return { format: 'v3-hitbook', book: res.book, damagedPages: res.damagedPages };
    }
    const text = textDecoder.decode(input);
    return openAnyProject(text);
  }

  const parsed = JSON.parse(input) as { version?: number };
  if (parsed && parsed.version === 2) {
    return { format: 'v2-json', book: deserializePaintBook(input), damagedPages: [] };
  }
  const doc = deserializeProject(input);
  return {
    format: 'v1-json',
    book: {
      version: 2,
      id: doc.id,
      name: doc.name,
      pages: [doc],
      activePageId: doc.id,
    },
    damagedPages: [],
  };
}

/**
 * Guard against silently dropping v3-only extensions (hidden frames, audio, 3D)
 * when exporting to legacy JSON.
 */
export function assertLegacyJsonExportSafe(hasExtensions?: HitbookManifest['hasExtensions']): void {
  if (!hasExtensions) return;
  const dropped: string[] = [];
  if (hasExtensions.hiddenFrames) dropped.push('hiddenFrames');
  if (hasExtensions.audio) dropped.push('audio');
  if (hasExtensions.scene3d) dropped.push('scene3d');
  if (dropped.length > 0) {
    throw new Error(`LEGACY_EXPORT_LOSS: cannot save to legacy JSON without losing [${dropped.join(', ')}]`);
  }
}
