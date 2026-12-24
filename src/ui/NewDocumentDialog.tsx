/**
 * ファイル → 新規 のモーダルダイアログ。FileMenus から React.lazy で読み込む。
 * 幅と高さは「最後に入力した値と単位」を寸法ごとに持ち、表示単位の切替では書き換えない
 * (mm → px → mm で丸め誤差を積まないため)。
 */
import {
  useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type MouseEvent,
} from 'react';
import { createPortal } from 'react-dom';

import { useStore } from '../state/store';
import '../styles/new-doc-dialog.css';
import { markEscapeHandled } from './menu-popover';
import {
  BINDING_OPTIONS, BLEED_QUICK_VALUES, buildNewBook, CANVAS_UNITS, clampMangaLength, convertSize,
  DEFAULT_NEW_DOC_FORM, DPI_QUICK_VALUES, estimateLayerMemoryMb, EXPRESSION_OPTIONS, fromPixels, isOverMemoryLimit,
  MANGA_GUIDE_COLOR, MANGA_LENGTH_LIMITS, mangaGuideGeometry, MAX_CANVAS_PX, MAX_DPI, MAX_PAGES, MEMORY_LIMIT_MESSAGE,
  NEW_DOC_PRESETS, NEW_DOC_STORAGE_KEY, optionLabel, rasterLayerCount, rawPixels, sanitizeNewDocForm, spineSide,
  SPINE_WIDTH_RATIO, START_PAGE_OPTIONS, toPixels, USAGE_DOC_NAMES, USAGES,
  type CanvasUnit, type InitialLayerKind, type MangaLengthKey, type MangaSettings, type NewDocForm,
  type NewDocPreset, type PaperMode, type UsageId,
} from './new-document-presets';
import { UiIcon } from './UiIcon';

interface Size {
  readonly text: string;
  readonly unit: CanvasUnit;
}

/** 長さは入力中の文字列のまま持ち、使う時に範囲へ収める。 */
type MangaDraft = Omit<MangaSettings, MangaLengthKey> & Readonly<Record<MangaLengthKey, string>>;

interface Draft extends Pick<NewDocForm,
  'usage' | 'name' | 'unit' | 'paperMode' | 'customPaperColor' | 'initialLayerKind' | 'multiPage' | 'mangaGuides'> {
  readonly manga: MangaDraft;
  readonly width: Size;
  readonly height: Size;
  readonly dpiText: string;
  readonly pageText: string;
}

const PAPER_OPTIONS: readonly (readonly [PaperMode, string])[] = [
  ['white', '白'], ['black', '黒'], ['transparent', '透過'], ['custom', 'カスタム'],
];
const LAYER_OPTIONS: readonly (readonly [InitialLayerKind, string])[] = [
  ['raster', 'ラスター'], ['vector', 'ベクター'],
];

const toMangaDraft = (m: MangaSettings): MangaDraft => ({
  ...m,
  trimWidth: String(m.trimWidth),
  trimHeight: String(m.trimHeight),
  bleed: String(m.bleed),
  innerWidth: String(m.innerWidth),
  innerHeight: String(m.innerHeight),
});

const toMangaSettings = (m: MangaDraft): MangaSettings => ({
  ...m,
  trimWidth: clampMangaLength('trimWidth', m.trimWidth),
  trimHeight: clampMangaLength('trimHeight', m.trimHeight),
  bleed: clampMangaLength('bleed', m.bleed),
  innerWidth: clampMangaLength('innerWidth', m.innerWidth),
  innerHeight: clampMangaLength('innerHeight', m.innerHeight),
});

function parseDpi(text: string): number {
  const dpi = Number(text);
  return dpi >= 1 && dpi <= MAX_DPI ? dpi : NaN;
}

/** 表示単位で見せる文字列。入力したままの単位なら書き換えない。 */
function shownText(size: Size, unit: CanvasUnit, dpi: number): string {
  if (size.unit === unit) return size.text;
  const value = convertSize(Number(size.text), size.unit, unit, dpi);
  return Number.isFinite(value) ? String(Math.round(value * 100) / 100) : '';
}

function loadDraft(): Draft {
  let form = DEFAULT_NEW_DOC_FORM;
  try {
    form = sanitizeNewDocForm(localStorage.getItem(NEW_DOC_STORAGE_KEY));
  } catch { /* 読めない環境では既定値を使う。 */ }
  return {
    usage: form.usage,
    name: form.name,
    width: { text: String(form.width), unit: form.unit },
    height: { text: String(form.height), unit: form.unit },
    unit: form.unit,
    dpiText: String(form.dpi),
    paperMode: form.paperMode,
    customPaperColor: form.customPaperColor.toLowerCase(),
    initialLayerKind: form.initialLayerKind,
    multiPage: form.multiPage,
    pageText: String(form.pageCount),
    mangaGuides: form.mangaGuides,
    manga: toMangaDraft(form.manga),
  };
}

function presetSummary(p: NewDocPreset): string {
  const pages = p.pageCount ? `・${p.pageCount}ページ` : '';
  return `${p.width}×${p.height} ${p.unit}・${p.dpi} dpi${pages}`;
}

function Segmented<T extends string>({ label, options, value, onChange }: {
  label: string;
  options: readonly (readonly [T, string])[];
  value: T;
  onChange: (next: T) => void;
}) {
  return (
    <div className="new-doc-group">
      <span className="new-doc-caption">{label}</span>
      <div className="new-doc-segmented" role="group" aria-label={label}>
        {options.map(([id, text]) => (
          <button type="button" key={id} data-value={id} aria-pressed={id === value} onClick={() => onChange(id)}>
            {text}
          </button>
        ))}
      </div>
    </div>
  );
}

function MangaGuides({ width, height, dpi, manga }: {
  width: number; height: number; dpi: number; manga: MangaSettings;
}) {
  const { bleed, trim, inner, marks } = mangaGuideGeometry(width, height, dpi, manga);
  const fontSize = height / 18;
  const spineWidth = Math.max(width, height) * SPINE_WIDTH_RATIO;
  const onRight = spineSide(manga.startPage, 0) === 'right'; // 作成する 1 ページ目と同じ辺
  return (
    <g className="new-doc-guides" stroke={MANGA_GUIDE_COLOR}>
      <rect data-guide="bleed" {...bleed} strokeDasharray="4 3" vectorEffect="non-scaling-stroke" />
      <rect data-guide="trim" {...trim} vectorEffect="non-scaling-stroke" />
      <rect data-guide="inner" className="new-doc-guide-inner" {...inner} vectorEffect="non-scaling-stroke" />
      {marks.map((mark, i) => <line key={i} data-guide="mark" {...mark} vectorEffect="non-scaling-stroke" />)}
      <rect className="new-doc-spine" data-guide="spine" data-binding={manga.binding}
        x={onRight ? width - spineWidth : 0} width={spineWidth} height={height} />
      <text className="new-doc-spine" data-guide="binding-label" fontSize={fontSize} writingMode="vertical-rl"
        textAnchor="middle" x={onRight ? width - fontSize : fontSize} y={height / 2}>
        {optionLabel(BINDING_OPTIONS, manga.binding)}
      </text>
    </g>
  );
}

function Preview({ width, height, dpi, paperMode, color, manga }: {
  width: number; height: number; dpi: number; paperMode: PaperMode; color: string; manga?: MangaSettings;
}) {
  const patternId = `new-doc-checker-${useId().replace(/:/g, '')}`;
  const cell = Math.max(1, Math.round(Math.max(width, height) / 24));
  const fill = {
    white: 'rgb(255 255 255)', black: 'rgb(0 0 0)', custom: color, transparent: `url(#${patternId})`,
  }[paperMode];
  const label = optionLabel(PAPER_OPTIONS, paperMode);
  const guideLabel = manga ? `、漫画原稿ガイド ${optionLabel(BINDING_OPTIONS, manga.binding)}` : '';
  return (
    <svg className="new-doc-canvas" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="xMidYMid meet"
      role="img" aria-label={`プレビュー ${width} × ${height} px、用紙色 ${label}${guideLabel}`}>
      {paperMode === 'transparent' && (
        <defs>
          <pattern id={patternId} width={cell * 2} height={cell * 2} patternUnits="userSpaceOnUse">
            <rect className="new-doc-checker-light" width={cell * 2} height={cell * 2} />
            <rect className="new-doc-checker-dark" width={cell} height={cell} />
            <rect className="new-doc-checker-dark" x={cell} y={cell} width={cell} height={cell} />
          </pattern>
        </defs>
      )}
      <rect className="new-doc-paper" width={width} height={height} fill={fill} />
      <rect className="new-doc-paper-edge" width={width} height={height} vectorEffect="non-scaling-stroke" />
      {manga && <MangaGuides width={width} height={height} dpi={dpi} manga={manga} />}
    </svg>
  );
}

export default function NewDocumentDialog({ onClose }: { onClose: () => void }) {
  const [draft, setDraft] = useState(loadDraft);
  const [failure, setFailure] = useState('');
  const nameEdited = useRef(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const pressedOnBackdrop = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const panelId = `${baseId}-presets`;
  const tabId = (usage: UsageId) => `${baseId}-tab-${usage}`;
  const mangaId = `${baseId}-manga`;

  const patch = (next: Partial<Draft>) => {
    setFailure('');
    setDraft((d) => ({ ...d, ...next }));
  };

  const patchManga = (next: Partial<MangaDraft>) => {
    setFailure('');
    setDraft((d) => ({ ...d, manga: { ...d.manga, ...next } }));
  };

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    nameInput.current?.focus();
    nameInput.current?.select();
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        markEscapeHandled(e);
        closeRef.current();
        return;
      }
      if (e.key !== 'Tab' || !dialog.current) return;
      // フォーカストラップ。端、またはダイアログ外にある時だけ折り返す。
      const items = Array.from(dialog.current.querySelectorAll<HTMLElement>('button, input, select'))
        .filter((el) => !el.matches(':disabled') && el.tabIndex >= 0);
      const at = items.indexOf(document.activeElement as HTMLElement);
      if (at >= 0 && at !== (e.shiftKey ? 0 : items.length - 1)) return;
      e.preventDefault();
      items[e.shiftKey ? items.length - 1 : 0]?.focus();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (opener?.isConnected) opener.focus();
    };
  }, []);

  const dpi = parseDpi(draft.dpiText);
  const rawWidth = rawPixels(Number(draft.width.text), draft.width.unit, dpi);
  const rawHeight = rawPixels(Number(draft.height.text), draft.height.unit, dpi);
  const pageNumber = Number(draft.pageText);
  const dpiInvalid = Number.isNaN(dpi);
  const widthInvalid = !(Number(draft.width.text) > 0 && Number.isFinite(Number(draft.width.text)));
  const heightInvalid = !(Number(draft.height.text) > 0 && Number.isFinite(Number(draft.height.text)));
  const pagesInvalid = draft.multiPage && !(Number.isInteger(pageNumber) && pageNumber >= 2 && pageNumber <= MAX_PAGES);
  const sized = !Number.isNaN(rawWidth) && !Number.isNaN(rawHeight) && !dpiInvalid;
  const valid = sized && !widthInvalid && !heightInvalid && !pagesInvalid;
  const widthPx = toPixels(Number(draft.width.text), draft.width.unit, dpi);
  const heightPx = toPixels(Number(draft.height.text), draft.height.unit, dpi);
  const pages = draft.multiPage && !pagesInvalid ? pageNumber : 1;
  const layerMb = estimateLayerMemoryMb(widthPx, heightPx);
  const manga = draft.mangaGuides ? toMangaSettings(draft.manga) : undefined;
  const overMemory = sized
    && isOverMemoryLimit(widthPx, heightPx, rasterLayerCount(draft.paperMode, Boolean(manga)), pages);
  const guideRects = manga && sized ? mangaGuideGeometry(widthPx, heightPx, dpi, manga) : null;
  const guidesOverflow = guideRects !== null && [guideRects.bleed, guideRects.inner]
    .some((rect) => rect.width > widthPx || rect.height > heightPx);
  const clamped = sized && (Math.round(rawWidth) > MAX_CANVAS_PX || Math.round(rawHeight) > MAX_CANVAS_PX);
  const physical = (px: number) => fromPixels(px, 'mm', dpi).toFixed(1);

  /** dpi を変える前に表示中の値を確定し、表示単位が px なら px を、mm などなら実寸を保つ。 */
  const setDpi = (dpiText: string) => {
    setFailure('');
    setDraft((d) => {
      const before = parseDpi(d.dpiText);
      return {
        ...d,
        dpiText,
        width: { text: shownText(d.width, d.unit, before), unit: d.unit },
        height: { text: shownText(d.height, d.unit, before), unit: d.unit },
      };
    });
  };

  const applyPreset = (p: NewDocPreset) => patch({
    width: { text: String(p.width), unit: p.unit },
    height: { text: String(p.height), unit: p.unit },
    unit: p.unit,
    dpiText: String(p.dpi),
    multiPage: Boolean(p.multiPage),
    ...(p.pageCount && { pageText: String(p.pageCount) }),
    mangaGuides: Boolean(p.manga),
    ...(p.manga && { manga: toMangaDraft(p.manga) }),
    ...(!nameEdited.current && { name: USAGE_DOC_NAMES[draft.usage] }),
  });

  const matchesManga = (expected: MangaSettings) => manga !== undefined
    && (Object.keys(expected) as (keyof MangaSettings)[]).every((key) => manga[key] === expected[key]);

  const isSelected = (p: NewDocPreset) => dpi === p.dpi && draft.multiPage === Boolean(p.multiPage)
    && (!p.manga || matchesManga(p.manga))
    && draft.width.unit === p.unit && Number(draft.width.text) === p.width
    && draft.height.unit === p.unit && Number(draft.height.text) === p.height;

  const moveTab = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = USAGES.findIndex((u) => u.id === draft.usage);
    const next = {
      ArrowRight: (at + 1) % USAGES.length,
      ArrowLeft: (at + USAGES.length - 1) % USAGES.length,
      Home: 0,
      End: USAGES.length - 1,
    }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    patch({ usage: USAGES[next].id });
    document.getElementById(tabId(USAGES[next].id))?.focus();
  };

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!valid || overMemory) return;
    try {
      const book = buildNewBook({
        name: draft.name, widthPx, heightPx, dpi, paperMode: draft.paperMode,
        customPaperColor: draft.customPaperColor, initialLayerKind: draft.initialLayerKind,
        multiPage: draft.multiPage, pageCount: pages, manga,
      });
      const applied = await useStore.getState().loadDocumentAsync(Promise.resolve(book));
      if (!applied) {
        setFailure('ドキュメントの作成を適用できませんでした。');
        return;
      }
    } catch (error) {
      setFailure(`作成できませんでした。サイズやページ数を減らしてください。(${error instanceof Error ? error.message : String(error)})`);
      return;
    }
    // 小数 4 桁まで残すと、単位を変えて保存しても次回の px が変わらない。
    const stored = (size: Size) => Math.round(convertSize(Number(size.text), size.unit, draft.unit, dpi) * 1e4) / 1e4;
    const form: NewDocForm = {
      usage: draft.usage,
      name: draft.name,
      width: stored(draft.width),
      height: stored(draft.height),
      unit: draft.unit,
      dpi,
      paperMode: draft.paperMode,
      customPaperColor: draft.customPaperColor,
      initialLayerKind: draft.initialLayerKind,
      multiPage: draft.multiPage,
      pageCount: pages,
      mangaGuides: draft.mangaGuides,
      manga: toMangaSettings(draft.manga),
    };
    try {
      localStorage.setItem(NEW_DOC_STORAGE_KEY, JSON.stringify(form));
    } catch { /* 保存できなくても作成は成功している。 */ }
    closeRef.current();
  };

  // 入力欄から文字を選択しながら外へドラッグしても閉じないよう、押下も解放も背景の時だけ閉じる。
  const onBackdrop = (e: MouseEvent) => e.target === e.currentTarget;

  const sizeField = (key: 'width' | 'height', label: string, invalid: boolean) => (
    <label className="new-doc-field">
      <span className="new-doc-caption">{label}</span>
      <input type="number" name={key} min="0" step="any" inputMode="decimal"
        value={shownText(draft[key], draft.unit, dpi)}
        aria-invalid={invalid || undefined} aria-describedby={invalid ? `${baseId}-size-error` : undefined}
        onChange={(e) => patch({ [key]: { text: e.target.value, unit: draft.unit } })} />
    </label>
  );

  const mangaField = (key: MangaLengthKey, label: string) => (
    <label className="new-doc-field">
      <span className="new-doc-caption">{label}</span>
      <input type="number" name={key} min={MANGA_LENGTH_LIMITS[key][0]} max={MANGA_LENGTH_LIMITS[key][1]}
        step="any" inputMode="decimal" value={draft.manga[key]}
        onChange={(e) => patchManga({ [key]: e.target.value })}
        onBlur={(e) => patchManga({ [key]: String(clampMangaLength(key, e.target.value)) })} />
    </label>
  );

  return createPortal(
    <div className="new-doc-backdrop"
      onPointerDown={(e) => { pressedOnBackdrop.current = onBackdrop(e); }}
      onPointerUp={(e) => { pressedOnBackdrop.current &&= onBackdrop(e); }}
      onClick={(e) => {
        const close = pressedOnBackdrop.current && onBackdrop(e);
        pressedOnBackdrop.current = false;
        if (close) onClose();
      }}>
      <div ref={dialog} className="new-doc-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
        <form noValidate onSubmit={create}>
          <header className="new-doc-header">
            <h2 id={titleId}>新規作成</h2>
            <div className="new-doc-tabs" role="tablist" aria-label="用途" onKeyDown={moveTab}>
              {USAGES.map((u) => (
                <button type="button" role="tab" key={u.id} id={tabId(u.id)} data-usage={u.id}
                  aria-selected={u.id === draft.usage} aria-controls={panelId}
                  tabIndex={u.id === draft.usage ? 0 : -1} onClick={() => patch({ usage: u.id })}>
                  {u.label}
                </button>
              ))}
            </div>
            <button type="button" className="new-doc-icon new-doc-close" aria-label="閉じる" title="閉じる" onClick={onClose}>
              <UiIcon name="close" />
            </button>
          </header>

          <div className="new-doc-body">
            <div className="new-doc-settings">
              <div className="new-doc-presets" role="tabpanel" id={panelId} aria-labelledby={tabId(draft.usage)}>
                {NEW_DOC_PRESETS[draft.usage].map((p) => (
                  <button type="button" key={p.id} data-preset={p.id} aria-pressed={isSelected(p)}
                    onClick={() => applyPreset(p)}>
                    <span>{p.label}</span>
                    <span className="new-doc-preset-meta">{presetSummary(p)}</span>
                  </button>
                ))}
              </div>

              <label className="new-doc-field">
                <span className="new-doc-caption">ファイル名</span>
                <input ref={nameInput} type="text" name="fileName" maxLength={120} autoComplete="off" value={draft.name}
                  onChange={(e) => { nameEdited.current = true; patch({ name: e.target.value }); }} />
              </label>

              <div className="new-doc-row">
                {sizeField('width', '幅', widthInvalid)}
                <button type="button" className="new-doc-icon" aria-label="縦横を入れ替え" title="縦横を入れ替え"
                  onClick={() => patch({
                    width: draft.height,
                    height: draft.width,
                    ...(draft.mangaGuides && {
                      manga: {
                        ...draft.manga,
                        trimWidth: draft.manga.trimHeight,
                        trimHeight: draft.manga.trimWidth,
                        innerWidth: draft.manga.innerHeight,
                        innerHeight: draft.manga.innerWidth,
                      },
                    }),
                  })}>
                  <UiIcon name="swap" />
                </button>
                {sizeField('height', '高さ', heightInvalid)}
                <label className="new-doc-field new-doc-unit">
                  <span className="new-doc-caption">単位</span>
                  <select name="unit" value={draft.unit} onChange={(e) => patch({ unit: e.target.value as CanvasUnit })}>
                    {CANVAS_UNITS.map((unit) => <option key={unit} value={unit}>{unit}</option>)}
                  </select>
                </label>
              </div>
              {(widthInvalid || heightInvalid) && (
                <p className="new-doc-error" id={`${baseId}-size-error`}>幅と高さには 0 より大きい数値を入力してください。</p>
              )}

              <div className="new-doc-row">
                <label className="new-doc-field new-doc-dpi">
                  <span className="new-doc-caption">解像度 (dpi)</span>
                  <input type="number" name="dpi" min="1" max={MAX_DPI} step="1" inputMode="numeric" value={draft.dpiText}
                    aria-invalid={dpiInvalid || undefined} aria-describedby={dpiInvalid ? `${baseId}-dpi-error` : undefined}
                    onChange={(e) => setDpi(e.target.value)} />
                </label>
                <div className="new-doc-segmented" role="group" aria-label="解像度の候補">
                  {DPI_QUICK_VALUES.map((value) => (
                    <button type="button" key={value} data-dpi={value} aria-pressed={dpi === value}
                      onClick={() => setDpi(String(value))}>
                      {value}
                    </button>
                  ))}
                </div>
              </div>
              {dpiInvalid && (
                <p className="new-doc-error" id={`${baseId}-dpi-error`}>解像度は 1 から {MAX_DPI} の範囲で入力してください。</p>
              )}

              <div className="new-doc-row">
                <Segmented label="用紙色" options={PAPER_OPTIONS} value={draft.paperMode}
                  onChange={(paperMode) => patch({ paperMode })} />
                {draft.paperMode === 'custom' && (
                  <input type="color" className="new-doc-color" name="paperColor" aria-label="用紙のカスタム色"
                    value={draft.customPaperColor}
                    onInput={(e) => patch({ customPaperColor: e.currentTarget.value })}
                    onChange={(e) => patch({ customPaperColor: e.target.value })} />
                )}
              </div>

              <Segmented label="初期レイヤー" options={LAYER_OPTIONS} value={draft.initialLayerKind}
                onChange={(initialLayerKind) => patch({ initialLayerKind })} />

              <div className="new-doc-row">
                <label className="new-doc-check">
                  <input type="checkbox" name="multiPage" checked={draft.multiPage}
                    onChange={(e) => patch({
                      multiPage: e.target.checked,
                      ...(e.target.checked && !(pageNumber >= 2) && { pageText: '4' }),
                    })} />
                  複数ページ
                </label>
                {draft.multiPage && (
                  <label className="new-doc-field new-doc-pages">
                    <span className="new-doc-caption">ページ数</span>
                    <input type="number" name="pageCount" min="2" max={MAX_PAGES} step="1" inputMode="numeric"
                      value={draft.pageText} aria-invalid={pagesInvalid || undefined}
                      aria-describedby={pagesInvalid ? `${baseId}-page-error` : undefined}
                      onChange={(e) => patch({ pageText: e.target.value })} />
                  </label>
                )}
              </div>
              {pagesInvalid && (
                <p className="new-doc-error" id={`${baseId}-page-error`}>ページ数は 2 から {MAX_PAGES} の整数で入力してください。</p>
              )}

              <label className="new-doc-check">
                <input type="checkbox" name="mangaGuides" checked={draft.mangaGuides}
                  aria-controls={draft.mangaGuides ? mangaId : undefined}
                  onChange={(e) => patch({ mangaGuides: e.target.checked })} />
                漫画原稿設定（トンボ・基本枠）
              </label>
              {draft.mangaGuides && (
                <div className="new-doc-manga" id={mangaId} role="group" aria-label="漫画原稿設定">
                  <div className="new-doc-row">
                    {mangaField('trimWidth', '仕上がり幅 (mm)')}
                    {mangaField('trimHeight', '仕上がり高さ (mm)')}
                  </div>
                  <div className="new-doc-row">
                    {mangaField('bleed', '裁ち落とし幅 (mm)')}
                    <div className="new-doc-segmented" role="group" aria-label="裁ち落としの候補">
                      {BLEED_QUICK_VALUES.map((value) => (
                        <button type="button" key={value} data-bleed={value}
                          aria-pressed={manga?.bleed === value} onClick={() => patchManga({ bleed: String(value) })}>
                          {value}mm
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="new-doc-row">
                    {mangaField('innerWidth', '基本枠(内枠) 幅 (mm)')}
                    {mangaField('innerHeight', '基本枠(内枠) 高さ (mm)')}
                  </div>
                  <div className="new-doc-row">
                    <Segmented label="綴じ位置" options={BINDING_OPTIONS} value={draft.manga.binding}
                      onChange={(binding) => patchManga({ binding })} />
                    <Segmented label="開始ページ" options={START_PAGE_OPTIONS} value={draft.manga.startPage}
                      onChange={(startPage) => patchManga({ startPage })} />
                    <Segmented label="基本表現色" options={EXPRESSION_OPTIONS} value={draft.manga.expressionColor}
                      onChange={(expressionColor) => patchManga({ expressionColor })} />
                  </div>
                </div>
              )}
            </div>

            <aside className="new-doc-preview" aria-label="プレビュー">
              <div className="new-doc-matte">
                {sized && (
                  <Preview width={widthPx} height={heightPx} dpi={dpi} paperMode={draft.paperMode}
                    color={draft.customPaperColor} manga={manga} />
                )}
              </div>
              <dl className="new-doc-readout tabular-nums">
                <dt>最終サイズ</dt>
                <dd data-readout="size">{sized ? `${widthPx} × ${heightPx} px` : '---'}</dd>
                <dt>物理サイズ</dt>
                <dd data-readout="physical">{sized ? `${physical(widthPx)} × ${physical(heightPx)} mm` : '---'}</dd>
                <dt>解像度</dt>
                <dd data-readout="dpi">{dpiInvalid ? '---' : `${dpi} dpi`}</dd>
                <dt>ページ数</dt>
                <dd data-readout="pages">{pages}</dd>
                <dt>1レイヤー目安</dt>
                <dd data-readout="memory">{sized ? `${layerMb.toFixed(1)} MB` : '---'}</dd>
                {manga && (
                  <>
                    <dt>仕上がり</dt>
                    <dd data-readout="trim">{`${manga.trimWidth} × ${manga.trimHeight} mm`}</dd>
                    <dt>裁ち落とし</dt>
                    <dd data-readout="bleed">{`${manga.bleed} mm`}</dd>
                    <dt>綴じ</dt>
                    <dd data-readout="binding">
                      {`${optionLabel(BINDING_OPTIONS, manga.binding)}・開始 ${optionLabel(START_PAGE_OPTIONS, manga.startPage)}`}
                    </dd>
                    <dt>基本表現色</dt>
                    <dd data-readout="expression">{optionLabel(EXPRESSION_OPTIONS, manga.expressionColor)}</dd>
                  </>
                )}
              </dl>
              <div className="new-doc-warnings" role="status">
                {sized && (widthPx > 4096 || heightPx > 4096) && (
                  <p className="new-doc-warning" data-warning="large">4096 px を超えるため、動作が重くなることがあります。</p>
                )}
                {clamped && (
                  <p className="new-doc-warning" data-warning="clamped">
                    上限の {MAX_CANVAS_PX} px に丸めるため、縦横比が指定と変わります。
                  </p>
                )}
                {guidesOverflow && (
                  <p className="new-doc-warning" data-warning="guides">
                    仕上がり・裁ち落とし・基本枠が用紙より大きいため、ガイドの一部が切れます。
                  </p>
                )}
              </div>
            </aside>
          </div>

          {overMemory && <p className="new-doc-error new-doc-failure" role="alert">{MEMORY_LIMIT_MESSAGE}</p>}
          {failure && <p className="new-doc-error new-doc-failure" role="alert">{failure}</p>}
          <footer className="new-doc-footer">
            <p className="new-doc-note">作成すると現在の作品は閉じます。保存していない内容は失われます。</p>
            <button type="button" className="new-doc-button" data-action="cancel" onClick={onClose}>キャンセル</button>
            <button type="submit" className="new-doc-button new-doc-primary" disabled={!valid || overMemory}>作成</button>
          </footer>
        </form>
      </div>
    </div>,
    document.body,
  );
}
