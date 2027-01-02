import type { SizedFile } from '../../io/files';
import { validateSheet } from '../../io/xdts-validation';
import { XDTS_HEADER, validateXdts, type XdtsValidationResult } from '../../io/xdts';

const maxBytes = 4_194_304;
const messages = {
  LIMIT_BYTES: '4 MiB 以下のファイルを選択してください。',
  INVALID_ENCODING: 'UTF-8 で保存したファイルを選択してください。',
  READ_FAILED: 'ファイルを読み込めませんでした。もう一度選択してください。',
};

function failure(code: keyof typeof messages): XdtsValidationResult {
  return {
    valid: false, errors: [{ code, path: '$', message: messages[code] }], warnings: [],
    summary: { scene: '', cut: '', name: '', duration: 0, trackCount: 0, exposureCount: 0, maxFrame: null },
  };
}

export async function checkSheet(file: SizedFile | undefined, current: () => boolean) {
  if (!file) return failure('READ_FAILED');
  if (file.size > maxBytes) return failure('LIMIT_BYTES');
  let bytes: ArrayBuffer;
  try { bytes = await file.read(maxBytes + 1); }
  catch { return failure('READ_FAILED'); }
  if (!current()) return;
  if (bytes.byteLength > maxBytes) return failure('LIMIT_BYTES');
  let raw: string;
  try { raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return failure('INVALID_ENCODING'); }
  // If the dynamically loaded adapter returns no report, run the same strict
  // validation directly. Never infer success from a missing result.
  return validateXdts(raw) ?? validateSheet(raw, XDTS_HEADER);
}

export function XdtsReport({ name, result }: { name: string; result: XdtsValidationResult }) {
  const { errors, warnings, summary: s } = result;
  return (
    <section role="region" aria-label="XDTS読込レポート" tabIndex={0}
      className="tabular-nums" style={{ overflowWrap: 'anywhere', lineHeight: 1.6 }}>
      <strong>{!result.valid ? '検証エラー' : warnings.length ? '警告あり' : '検証OK'}</strong>
      <div><bdi>{name}</bdi></div>
      <div aria-live="polite">エラー {errors.length} 件 / 警告 {warnings.length} 件</div>
      <div>シーン <bdi>{s.scene || '未設定'}</bdi> / カット <bdi>{s.cut || '未設定'}</bdi></div>
      <div>シート名 <bdi>{s.name || '未設定'}</bdi></div>
      <div>長さ {s.duration} コマ / トラック {s.trackCount} 本</div>
      <div>露出 {s.exposureCount} 件 / 最大コマ番号 {s.maxFrame ?? <span aria-label="該当なし">&#8212;</span>}</div>
      {[...errors, ...warnings].map(({ code, path, message }, i) => (
        <div key={i} style={{ borderTop: '1px solid var(--studio-border)', paddingBlock: 4 }}>
          <strong>{i < errors.length ? 'エラー' : '警告'} {code}</strong>
          <div className="ex-status">{path}</div>{message}
        </div>
      ))}
    </section>
  );
}
