# HIT Paint → CLIP STUDIO PAINT EX 相当 統合設計図

> **作成経緯**: Fable（`claude-fable-5-2`）・Astra（`gpt-6.2-astra`）・Carbon（`gemini-4-carbon-high`）の 3 モデル並列設計および 3 方向クロスレビューで完全合意した正本ブループリント。  
> **比較基準**: Windows 版 CLIP STUDIO PAINT EX 5.2.0（公式機能一覧および実機ベンチマーク基準）。  
> **開発分担**: **Phase 0〜5 を Codex `/goal` で実装・自動検証**し、**Phase 6（EX ワークスペース UI 刷新・最終統合・実機 QA）を Antigravity で仕上げる**。

---

## 0. 合意済みの前提・ガバナンス（D1〜D6 確定）

1. **履歴の意味論（D1）**: ページ別履歴（LRU 破棄まで保持）＋ブック別履歴の 2 スコープ構成。同一ページ内の別フレーム対象 Undo/Redo はフォーカスを勝手に移動せず非表示フレームへ直接適用＋トースト通知（ストローク/ドラッグ中は排他ロック）。
2. **過大頂点図形の扱い（D2）**: 新規・編集時は共通予算 `Vmax(H)` 超過を即拒否（サイレントクランプ禁止）。旧 v1 読込時のみ 1 回限り `Smax` へクランプ修復＋既存画素保持＋修復報告を返す。
3. **3D レンダラ（D3）**: `Scene3Renderer` ポート越しの遅延 `import('three')`。アプリ全体の WebGL2 コンテキストを最大 2 個（常設 2D 用 1 ＋ 遅延 3D 用 1）に厳格制限。
4. **UI Freeze（D4）**: Phase 0〜5 の間、`src/App.tsx`, `src/ui/**`, `src/styles/**` の差分は 0 行（`scripts/check-ui-freeze.mjs` で CI 強制）。Phase 6 で Antigravity が UI Freeze を解除して EX ワークスペースを仕上げる。
5. **EX 5.2.0 比較と honest 判定（D5）**: Phase 0 で基準線を採取し、各機能の到達度を `実装済・自動試験合格` / `EX 5.2.0 実検体一致` / `近似・制限あり` / `検体未確認` の 4 区分で個別に記録する（フォールバック成功による完全互換繰り上げ禁止）。
6. **作業ツリー基点固定（D6）**: Phase 0 着手前に未コミット作業ツリーを 1 コミットに固定し、`TREE_HASH` を確定してから P0 失敗再現テスト（red）を追加する。

---

## 1. ターゲット全体アーキテクチャ & 機械強制ルール

```mermaid
flowchart TB
  UI["src/ui/* + src/styles/*<br/>(Phase 0-5 凍結 / Phase 6 Antigravity 専管)"]
  PLATFORM["src/platform/browser/*<br/>(Canvas / WebGL2 / WebAudio / WebCodecs / OPFS アダプタ)"]
  STATE["src/state/*<br/>(store.ts ≤300行ファサード + 9 Slice + CommandBus + History)"]
  RENDER["src/render/*<br/>(WebGL2 25ブレンド / Split-Backdrop / StageRenderPort)"]
  IO["src/io/*<br/>(.hitbook ZIP64 / PSD / SUT / CLIP / PDF / Video)"]
  DOMAIN["src/domain/* (engine / manga / anim / scene3d / vector / text / filters)"]
  CORE["src/core/* (document / compositor / history / tile-store / guides)"]
  TYPES["src/types/* (単一の真実・DOM型ゼロ)"]

  UI --> STATE
  UI --> PLATFORM
  PLATFORM --> RENDER
  STATE --> DOMAIN
  STATE --> CORE
  STATE --> IO
  RENDER --> CORE
  IO --> DOMAIN
  IO --> CORE
  DOMAIN --> CORE
  CORE --> TYPES
```

### 機械強制ゲート（Phase 1 導入・全 Phase 維持）
- **`tsconfig.headless.json`**: `src/types/`, `src/core/`, `src/domain/`, `src/state/`, `src/render/stage-port.ts` に DOM 型を一切含めない。ブラウザ API は `src/platform/browser/` へ隔離。
- **`test/arch/dependency-rules.test.ts`**: レイヤー逆流・循環依存 0 件を機械検査。
- **`scripts/check-ui-freeze.mjs`**: Phase 0〜5 の間、`src/App.tsx`, `src/ui/**`, `src/styles/**` の変更 0 行を検証。
- **初期 JS gzip 上限 `≤ 125 KB`**: 全 Phase CI ゲート。`three`, `ag-psd`, `sql.js`, WebCodecs muxer, PDF writer, `.sut` パーサ等は動的 `import()` 分離。

---

## 2. 統一タイル階層・メモリ予算・データモデル・永続化

### 2.1 64 / 256 / 2048 整数倍 3 層タイル標準
| 階層 | サイズ | 用途 | 規則 |
|---|---|---|---|
| **L1: ライブ打点・差分** | `64 × 64` 疎タイル | `TiledCoverageBuffer`（ストローク被覆・Undo 差分） | 4K 短いストローク確保を 48〜240 MiB → `< 2 MiB`。全面塗り最悪ケース時は密配列/行スパンへ自動退避。 |
| **L2: 永続・CoW・セル** | `256 × 256` 内容アドレスタイル | `.hitbook` ZIP64 `chunks/<sha256>` / `CelBank` / ページスタブ LRU | `4 × 4` 個の 64 タイルが 1 個の 256 タイルへ境界誤差ゼロで集約。SHA-256 で重複排除。 |
| **L3: 大判 GPU FBO** | `2048 × 2048` タイル FBO | `src/render/gpu-compositor.ts` | `MAX_TEXTURE_SIZE` 超過キャンバスの分割合成用。 |
| *（ストリーム専用）* | *256 行帯* | PDF 出力・連続ストリーム I/O 専用 | 永続単位には不採用。 |

### 2.2 3 本立てメモリ予算
- **Pool A（非アクティブページ ＆ 保存ストリーム）**: `≤ 128 MiB`（ページスタブ LRU 配下、未表示ページは遅延読込・破棄可能）
- **Pool B（GPU VRAM キャッシュ）**: `≤ 512 MiB` LRU（2D テクスチャ＋3D シーン合計）
- **Pool C（アクティブページ展開タイル）**: 別枠（4K 20 層 ≈ 660 MiB を許容しつつタイル CoW で複製増を抑制）

### 2.3 統合 TypeScript モデル骨格（既存 `Layer.kind` 3 種維持）
新規 `kind` は増やさず、`Layer.kind` (`'raster' | 'group' | 'adjustment'`) + `role` + ペイロード + ラスタキャッシュで後方互換を維持する。

```ts
export type BlendMode =
  | 'normal' | 'darken' | 'multiply' | 'color-burn' | 'linear-burn' | 'darker-color'
  | 'lighten' | 'screen' | 'color-dodge' | 'glow-dodge' | 'add' | 'add-glow' | 'lighter-color'
  | 'overlay' | 'soft-light' | 'hard-light' | 'vivid-light' | 'linear-light' | 'pin-light' | 'hard-mix'
  | 'difference' | 'exclusion' | 'subtract' | 'divide'
  | 'hue' | 'saturation' | 'color' | 'luminosity'
  | 'pass-through'; // group 専用（計 25 モード + pass-through）

export type LayerRole =
  | 'standard' | 'panel-folder' | 'balloon' | 'screentone'
  | 'scene3d' | 'cel-folder' | 'camera-folder';

export interface FrameOwner {
  pageId: string;
  frameId: string;
  pageSession: number;
}
```

### 2.4 `.hitbook` ZIP64 ＆ OPFS 原子的永続化
- **コンテナ**: ZIP64（`.hitbook` / `.hitproj`）。必須コーデックは `raw/STORE`・`raw/Deflate`・`png/STORE`（`zstd` は WASM 依存のため v3 書き出し禁止・読取任意）。
- **後方互換**: v1 単ページ JSON / v2 複数ページ JSON を同一の「開く」入口から完全読み込み（旧ファイル非改変）。未表示フレーム・音声・3D を旧 JSON へ無警告で落とすことを禁止。
- **原子的保存**: 開始時点の不変 revision を固定し、`chunks/<sha256>` → ページ記述 → `manifest.json` → 中央ディレクトリ/末尾の順に一時出力。再読検証成功時のみ OPFS 世代ポインタを IndexedDB 単一トランザクションで切替（OPFS 不可・quota 超過時は ZIP64 直接出力へ退避）。破損タイル参照ページは `damagedPages` へ隔離し正常ページを保全。

---

## 3. コンポーネント別詳細仕様（Phase 0〜5: Codex `/goal` 範囲）

### 3.1 Phase 0: 既知 R3 不合格 3 件の根本修正（P0-A / P0-B / P0-C）
- **P0-A（クロスフレーム ID 衝突）**:
  - 履歴コマンドの作成時に宛先 `FrameOwner(pageId, frameId, pageSession)` を固定。
  - テキスト・シェイプ・ベクター挿入を単一の 2 相 ID 名指しパッチ `InsertLayer` へ統合（全前提検証→一括適用、同一 ID・同内容は冪等、異内容衝突時は `conflict` 拒否し履歴カーソルを進めない）。
- **P0-B（星・多角形の過大頂点数）**:
  - 共通の純粋予算関数 `Vmax(H) = Math.min(65535, Math.floor(268435456 / H))`、`Smax(H, isStar)` を `shape.ts` / `store.ts` / `project.ts` / `book.ts` で共有。
  - 新規・編集は超過時に確保前拒否（`pathAllocations === 0`）。旧 v1 読込時のみ 1 回限り `Smax` へクランプ＋既存画素保持＋修復報告。
- **P0-C（リサイズ Undo による他フレーム層消失）**:
  - フレーム丸ごと置換を廃止し、`ResizeEntry` 専用パッチ（外帯 `outsideFrom`/`outsideTo` 退避＋生存全フレーム・全レイヤーへの整数変位 `±d` 合成リマップ）へ刷新。後発追加・改名・削除を保全し、テキスト/シェイプ/ベクター座標も同期。

### 3.2 描画エンジン ＆ WebGL2 フルコンポジタ（`src/render/*`, `src/engine/*`）
- **WebGL2 全 25 ブレンド＋`pass-through`＋`R8` マスク＋クリッピング＋調整レイヤー**:
  - CPU 参照実装と全 25 モード `±1/255` 一致契約。
  - レイヤーマスク・コマ枠マスクは `LayerTextureCache` の `R8` スロットへ `texSubImage2D(UNPACK_ROW_LENGTH)` でダーティ矩形のみ部分転送。
  - 9 種調整レイヤー（1D LUT）＋ 3D LUT（`sampler3D`）＋ 帯域制限トーンシェーダを GPU 化。
- **3 層 Split-Backdrop ＆ Zero-Readback**:
  - ライブ描画中は `BelowCache` / `ActivePreview` / `AboveChain` + `gl.scissor` で `ViewportPresenter` へ直結し、対話時の 48 MiB `readPixels`（~25 ms）を 0 回にする（保存・ハッシュ・書き出しは CPU 合成維持）。
  - Phase 2 で `?harness=1` 計測を完了し、Phase 6 で本番 `PaintStage` へ接続。
- **ペン物理量・手ブレ補正・疎タイルブラシ**:
  - `PointerSample` へ `altitude` / `azimuth` / `twist` / `pointerType` 拡張。
  - 240 Hz 正規化臨界減衰バネ手ブレ補正（0〜100）、入り抜き（`.sut` `useIn`/`useOut` 接続）、ベジェ後補正（0〜100）、`TipMipChain`、水彩混色。
- **EX 5.2.0 対比ベンチマーク目標（Chrome 本番・4K `4096×3072` 20 層）**:
  - `beginStroke`: `≤ 0.5 ms`（Phase 1 出口）
  - ライブ描画入力→フレーム反映 p50: `≤ 8 ms`（p95 併記）
  - ストローク確定（疎ブラシ）: `≤ 12 ms`（全面塗り最悪ケースも別枠計測）
  - 初期 JS gzip: `≤ 125 KB`

### 3.3 マンガ EX ＆ 複数ページ（`src/domain/manga/*`, `src/io/pdf.ts`）
- **見開き ＆ 印刷座標系**: `Spread`（右/左綴じ・ノド mm・断ち切り/内枠/トンボ）。跨ぎ描画は単一原本＋左右クリップビューで保持し、単ページ分割時も可逆。
- **コマ枠フォルダー**: 半平面ポリゴン集合演算によるガター幅付きナイフ分割（凹多角形・穴・ベジェ de Casteljau 復元）。輪郭マスクは `(outlineRev, dpi, 256tile)` キャッシュで `R8` GPU 合成。
- **フキダシ**: 本体＋複数しっぽの Polygon Union による繋ぎ目なし枠線・塗り（縦横本文再編集可）。
- **非破壊網点トーン**: DPI 連動・原点固定の線数/角度/形状。表示は GLSL 帯域制限シェーダ（縮小モアレゼロ）、印刷/1bit 書き出しは 4×4+ 面積順位評価。モアレ周波数ビート警告＋マスク削り/貼り増し。
- **帯ストリーミング PDF 書き出し**: 256 行帯ストリーミング、`MediaBox`/`BleedBox`/`TrimBox`、トンボ、単ページ/見開き一括書き出し。

### 3.4 アニメーション EX（`src/domain/anim/*`, `src/io/video.ts`）
- **セルバンク ＆ タイムシート（`timeline-v3`）**: 単一レイヤーツリー内の `CelBank`（`256×256` 不変タイル共有）＋疎マッピング `CelTrack`（旧 `durationMs` 互換）。有理 FPS `Rate`（`24000/1001` 等）。
- **2D カメラフォルダー**: `log(zoom)`・最短弧角度・Float64 行列のキーフレーム補間（`hold` / `linear` / `cubic-bezier` / `catmull-rom`）。
- **音声同期**: 48 kHz Web Audio マスタークロック基準でセル表示・スクラブ・書き出しを同期。
- **書き出し**: WebCodecs オフライン CFR（`encodeQueueSize ≤ 4`、Mediabunny 後継 muxer 境界）＋ `MediaRecorder`（非 CFR 制限明示）＋ 連番 PNG+ZIP。

### 3.5 3D 作画支援（`src/domain/scene3d/*`, `src/platform/browser/three-renderer.ts`）
- **遅延 Three.js ＆ コンテキスト予算**: 最大 2 個の WebGL2 コンテキスト。3D 操作時のみ `texImage2D(threeCanvas)`/`ImageBitmap` 経由で 2D 側へ転送（`readPixels` 0 回維持）、静止時は `Layer.pixels` キャッシュ参照で `webglcontextlost` 耐性確保。
- **デッサン人形**: プロシージャル人体リグ（swing–twist 関節制限・2 ボーン解析的 IK＋FABRIK/CCD）＋ glTF/VRM ローダーアダプター。姿勢・カメラ・光源をシーン JSON 永続化。
- **パース定規**: 同次座標 `v(e)` による 1/2/3 点透視定規（無限遠消失点・ロール地平線・ヒステリシススナップ）を 3D カメラと同期。
- **LT 変換**: MRT/複数パス（Depth + Normal + ObjectID）→ タイル境界 halo 付き Sobel/Roberts＋細線化＋トーン階調帯＋ベクター線抽出。

### 3.6 ファイル相互運用（`src/io/*`）
- **PSD**: 編集可能横書き文字（`TySh` UTF-16 run）、非破壊レイヤーマスク（元 RGBA と分離可逆）、6 種調整レイヤー、`pass-through`/独立グループ。縦書き writer は検証済み経路確立までラスタ外観＋変換報告（完全互換繰り上げ禁止）。
- **`.sut`**: スキーマ fingerprint＋列別 Effector・マルチ先端・紙質・入り抜き・傾き・デュアルブラシ抽出。未対応機能は `unresolved` ID 報告、前ブラシ設定残留禁止。
- **`.clip`**: `CSFCHUNK`/`CHNKSQLi` 識別。独自スキーマ全機能往復、純正ファイルは取得できた解像度・プレビュー・構造と忠実度を明示（空画素の成功扱い禁止）。

---

## 4. Codex `/goal` ⇄ Antigravity Phase 6 境界契約

- **`store.ts` ≤ 300 行ファサード**: 既存 1,123 テスト互換（`store-surface.test.ts` で加算のみ許可）を維持しつつ、内部を **9 ドメイン Slice**（`book`, `document`, `layer`, `tool`, `selection`, `manga`, `anim`, `scene3d`, `history`）へ解体。
- **4 種単調増加リビジョン**: `rev`（確定画素）/ `previewRev`（ライブ打点）/ `selectionRev`（選択マスク）/ `structureRev`（構造変更）。全 `CommandSpec` が更新リビジョンを宣言。
- **純粋オーバーレイ Selector**: `StageOverlayScene` と `hitTestHandle` は DOM 型ゼロの `src/state/selectors/overlay.ts` に配置し、`StageRenderPort` の `PresentSurface` 経由でブラウザ実装と分離。
- **Phase 6（Antigravity 専管）範囲**:
  - `src/App.tsx`（70 KB）→ `StudioShell`（≤ 120 行）＋ **12 ドッキングパレット**（Tool / Sub Tool / Tool Property / Layer 仮想ツリー / Layer Property[境界・トーン・表現色・LT] / Color Studio / Sub View / Navigator[表示反転] / Timeline / Page Manager[見開き・ストーリー] / Quick Access / Command Bar）
  - `src/input/shortcut-service.ts`（250 ms 一時ツール切替・IME 自動無効化・JSON カスタマイズ）＋単一 `StageInputController`
  - Dark Graphite Studio トークン（`src/styles/tokens.css`・`tabular-nums`・WCAG AA）＋ Zero-Readback `ViewportPresenter` 本番接続。

---

## 5. Phase 0〜6 実行ロードマップ

| Phase | 担当 | リスク | 主なスコープ | 必須出口ゲート |
|---|---|---|---|---|
| **Phase 0** | Codex `/goal` | R3 | 基点コミット固定、P0-A/B/C 根本修正、EX 5.2.0 基準線採取 | **R1〜R7** 全合格（修正前 red 固定）、既存 1,123 テスト・ビルド緑 |
| **Phase 1** | Codex `/goal` | R2 | `tsconfig.headless.json`, `check-ui-freeze.mjs`, `store.ts` 9 Slice 化、25 ブレンド型定義、`64×64` 疎タイル＋手ブレ補正/入り抜き | 依存ルール 0 違反、UI 差分 0 行、`beginStroke ≤ 0.5 ms`、初期 JS gzip `≤ 125 KB` |
| **Phase 2** | Codex `/goal` | R3 | `.hitbook` ZIP64（`256×256` SHA-256 タイル）＋ OPFS 原子保存、WebGL2 25 ブレンド＋R8 マスク/クリッピング | v1/v2→v3 往復・電源断耐性合格、WebGL2 25 モード `±1/255` 一致、ライブ p50 `≤ 8 ms`（`?harness=1`） |
| **Phase 3** | Codex `/goal` | R3 | 見開き・印刷 mm 座標、コマ枠分割、フキダシ、非破壊網点トーン、帯ストリーミング PDF | **M1〜M7** 全合格、B4 600dpi・PDF Box/トンボ検証通過 |
| **Phase 4** | Codex `/goal` | R3 | `CelBank`＋タイムシート、2D カメラ、48 kHz 音声同期、WebCodecs/MediaRecorder/連番書き出し | **A1〜A6** 全合格、PTS/尺/A-V 同期検証通過 |
| **Phase 5** | Codex `/goal` | R3 | 遅延 Three.js 3D 人形・IK/FK・パース定規・LT 変換、ファイル互換（PSD/SUT/CLIP/ZIP64 64P 4K）、4K 20 層ソーク | **D1〜D5**・**I1〜I10** 全合格、確定 `≤ 12 ms`、3 本メモリ予算順守、WebGL2 コンテキスト `≤ 2` |
| **Phase 6** | **Antigravity** | R2/R3 | UI Freeze 解除、`App.tsx` 解体、12 パレット EX ワークスペース、ショートカット、Zero-Readback 本番接続、実機 QA | 全 35 ゲートの実 UI 経路再通過、EX 5.2.0 同条件ベンチ・ビジュアル QA 合格 |

---

## 6. 全 35 自動受け入れゲート（Codex `/goal` 検証マトリクス）

### 共通検査コマンド（全 Phase 必須）
```bash
npm run typecheck
npx tsc -p tsconfig.headless.json --noEmit
node scripts/check-ui-freeze.mjs        # Phase 0〜5 必須
npm test
npm run build                           # 初期 JS gzip ≤ 125 KB
```

### P0 受け入れゲート（R1〜R7）
| ID | 入力・手順 | 期待結果 | 自動検証アサーション |
|---|---|---|---|
| **R1** | 2ページ目 F0 で文字作成→`addAnimFrame`→F0 で Undo→F1 表示で Redo（図形・ベクターでも反復） | Redo は F0 だけに復元。F1 は編集前と同じ。どちらを表示しても保存可 | 各遷移で `new Set(ids).size===ids.length`、`hash(F1)===beforeF1`、各フレームで `deserializePaintBook(saveBookJson())` |
| **R2** | 複製後に F1 の文字・マスクを編集。F0 の並べ替え、対象フレーム削除、ページ切替を挟む | F0 の履歴は F1 を変更せず、削除したフレームを復活させない | 型付き配列の参照独立、全フレーム ID・順序・選択・画素照合。履歴適用故障注入でスタック位置不変 |
| **R3** | 8×8、5×5 星、`sides=32767,32768`。多角形 `65535,65536`、省略、小数、`NaN`、高さ由来上限 | 境界内だけ生成。拒否では履歴・画素不変 | 純粋検証の頂点数照合。拒否時 `pathAllocations===0`。公開ストア作成・編集後に v2 保存 |
| **R4** | 旧 v1 の 32,768 芒＋既知画素を単ページ・作品 UI から開き、v2 保存・再読込・辺数再編集 | 初期画素一致、実効値 32,767、修復報告 1 件、再編集可。不正な生 v2 は拒否 | `equalBytes(cache,fixture)`、`repair.originalSides===32768`、不正入力前後 `sameWorkspace()` |
| **R5** | F0 で 8→10、F1 にレイヤー追加・既存層塗替え・改名・削除、F0 で寸法 Undo→Redo | F1 の追加・改名・削除を保持。重なりの画素は双方の寸法で保持 | 独立行コピー参照実装と全 RGBA・mask・ID 列を比較 |
| **R6** | 非原点 crop、中心 8→11、選択解除、後発フレーム、ベジェ・文字を組み合わせ 20 往復 | 外帯と新設層も復元、座標 1px ドリフト・選択復活なし | 各往復で `hash(allFrames)===reference`、アンカー・ハンドル・選択・寸法比較 |
| **R7** | 既存 MP-01〜06 と本番 Chrome で R1/R4/R5 の保存ボタン・再読込 | 公開 API と実 UI の両方で再現消滅 | `npm test -- test/acceptance/multipage.test.ts`、追加 `r3-history.test.ts`、ブラウザ実ファイル往復 |

### マンガ EX 受け入れゲート（M1〜M7）
| ID | 入力・手順 | 期待結果 | 自動検証アサーション |
|---|---|---|---|
| **M1** | 異幅・異 DPI の 2 ページを両綴じ結合。ノド跨ぎ曲線→分割・再結合 | 読書順・左右・線位相・ページ ID 保持、片側編集独立 | 四隅で `inverse(T)*T` 誤差 `<1e-7 mm`、左右切出しと同 DPI 参照画像比較 |
| **M2** | 300 dpi、仕上がり 300×600 px、bleed 3 mm、トンボあり。ページ指定・一括 PNG/PSD/PDF | 仕上がり 72×144 pt。箱・DPI・ページ順一致、トンボは bleed 外 | `pdfinfo -box`、`pdftoppm`、PNG `pHYs`・PSD 解像度独立読取、座標誤差 `<0.01 pt` |
| **M3** | 日本語横縦混在、埋込可/不可フォント、下層依存調整。64 ページ PDF 出力と途中取消 | 対応文字抽出可、フォールバック部外観保持、取消で旧出力保持 | `qpdf --check`、`pdftotext`、外観 golden、同時展開ページ `≤1`、未完出力公開 0 件 |
| **M4** | 幅 100 px 長方形を中央垂直分割（`gx=6`、枠線幅 2）。凹形・穴・ベジェ・接線 | 中心線間 8 px、空き 6 px。穴保存、接触のみは無操作 | 断面測定、領域和＋除去帯面積が格子誤差内、自己交差 0 |
| **M5** | 枠ロック→枠外描画→枠移動。4 種フキダシ×3 種しっぽ、本文変更・保存 | 枠外の元画素が出現。根元に内部線なし。縦横本文再編集可 | 子画素ハッシュ不変、根元断面内部線数 0、保存前後輪郭・本文・配置一致 |
| **M6** | 600 dpi / 60 LPI、0/25/50/90/100%、4 網形状、回転、タイル境界、1bit、削り→Undo | 周期 10 px、両端厳密、中間黒面積誤差 ≤2pt、継ぎ目なし | 1024² 黒面積測定、全画面とタイル出力 bytes 一致、1bit 値集合、マスク Undo ハッシュ |
| **M7** | 近接角の 2 格子と低 DPI 原稿を縮小表示・印刷 | ビート警告再現、低解像度選択が出力反映 | 既知周波数差と FFT ピーク 1 ビン以内、濃度プレビューと面積平均比較 |

### アニメーション EX 受け入れゲート（A1〜A6）
| ID | 入力・手順 | 期待結果 | 自動検証アサーション |
|---|---|---|---|
| **A1** | 4K 同一セルを 120 フレーム露出。空セル・2 コマ打ち・途中上書き。複製後 1 タイル編集 | ホールド追加で画素増分 0。複製側のみ変更。共有セル編集は全指定反映 | `uniquePixelBytes(afterHold)===before`、複製 dirty tile=1、全時刻セル ID 一致 |
| **A2** | 旧 3 フレーム（50/150/80 ms、同レイヤー ID・異画素）を移行・保存・再編集 | 境界・オニオン・GIF 順と尺・セル独立性を保持 | 境界時刻で旧 `resolveFrameAt` 比較、再読込後全セル SHA 一致 |
| **A3** | 350°→10°、zoom 1→4、非等間隔キー、4 補間、サブピクセルパン | 線形中点 360° 相当・zoom 2。逆順シーク同一。カメラ枠と出力対応 | `maxCornerError<1e-6 px`、往復シーク画像ハッシュ一致、静止区間座標分散 0 |
| **A4** | 48 kHz クリック音、負オフセット、トリム、200 ms 表示停止、100 回シーク | 音声基準で正しいセルへ復帰。旧音重複なし。保存後もピーク一致 | 仮想時計 `frame===reference(time)`、PCM ピーク誤差 ≤1 sample、旧世代発音ノード 0 |
| **A5** | `24000/1001` fps、240 フレーム、画面フラッシュ＋クリックを MP4 / WebM 出力 | 240 コマ、尺 10.01 秒、コンテナ精度内 PTS、音声トラックあり | `ffprobe -show_streams -show_frames`、PCM と発光差 ≤1 フレーム、`encodeQueueSize ≤ 4` |
| **A6** | 映像可/音声不可・エンコーダ失敗・録画のみ・全不可・取消を注入 | 能力どおり動作。厳密 CFR 要求は連番で全コマ保持 | 経路選択表全分岐、ZIP 件数・欠番 0・各 PNG ハッシュ、失敗時 `finalizedFiles===0` |

### 3D 作画支援受け入れゲート（D1〜D5）
| ID | 入力・手順 | 期待結果 | 自動検証アサーション |
|---|---|---|---|
| **D1** | 2D 起動→3D を 20 ページ表示→強制 context loss→復帰 | 3D 遅延ロード、コンテキスト増殖なし、消失中も保存可 | 初期 3D chunk 0、作成コンテキスト ≤2、`WEBGL_lose_context` 前後姿勢 JSON 一致 |
| **D2** | 人形手足を到達可能/根同一/到達不能点へピン。体型変更・IK/FK 切替 | 制約内・骨長維持・有限値。到達可能検体 1 mm 以内 | `abs(norm(q)-1)<1e-6`、骨長差 `<1e-5 m`、切替前後末端差検証 |
| **D3** | 水平カメラ、yaw/pitch/roll、正投影。各軸平行線を直接投影し定規と比較 | 有限 VP 入射・無限遠平行方向・ロール地平線が正確 | 正規化残差 `<1e-6`、スナップ垂直距離 `<0.01 px`、微小往復で軸切替 0 |
| **D4** | 立方体・同一平面・同色異 ID・球・薄板を LT（MRT/複数パス/タイル） | シルエットと指定稜線抽出、平面内部偽線なし、トーン帯再編集可 | 固定ソフト GPU golden、平面内部線 0、ベクター中心線 Hausdorff ≤0.5 px、継ぎ目 0 |
| **D5** | シーン保存→キャッシュ破棄→再起動→再ポーズ。素材・キャッシュ個別破損 | 正常時再描画可。欠損時は診断と利用可能表現を保持 | 正準シーン SHA 一致、固定 renderer RGBA 一致、別 GPU 境界 ≤1 px・非境界 99% ≤2/255 |

### ファイル相互運用受け入れゲート（I1〜I10）
| ID | 入力・手順 | 期待結果 | 自動検証アサーション |
|---|---|---|---|
| **I1** | 外部製品作成の横縦・欠落フォント・日本語改行・混在 run を PSD→編集→PSD | UTF-16 run・文字列・方向・フォント名・サイズ・整列・見本保持 | 独立 PSD デコーダ比較、EX/Photoshop 往復比較（縦書き代替出力は別判定） |
| **I2** | 非 255 元 A、マスク `[0,128,255]`、負原点・相対・disabled・矩形外色 0/255 | 元 RGBA とマスクが別々に可逆、disabled 切替で元絵復帰 | `equalBytes(srcRGBA,outRGBA)`、mask rect/flags/bytes 一致、合成 A ±1 |
| **I3** | 6 種調整を個別・複合、半透明の通過群/独立群、2 段 clip、基底非表示 | パラメータ・群順・連鎖を保持、通過群と独立群の差異再現 | 調整 descriptor 比較、実製品 golden 色票比較 |
| **I4** | EX の一設定差分 SUT ペア（3 先端・方向/ランダム・紙・入り抜き・tilt・dual） | 設定対応の行・列・素材だけが結果を変更 | SQLite 列・素材 SHA 固定、固定 seed 打点列・径・流量を参照値比較 |
| **I5** | 複数 Variant 行順変更、素材欠落、先頭サムネ PNG、未知 effector、前ブラシ副先端 | 選択 Variant 不変、欠落機能のみ報告、前ブラシ残留 0 | 行順前後 recipe 同値、`unresolved` feature ID 一致、既存 wave35〜39 回帰 |
| **I6** | 独自 CLIP 新旧、純正コンテナ、低解像度 preview、入れ子、preview なし/破損 | 独自版全機能往復。純正は解像度・構造・忠実度表示、空画素成功なし | SQLite `integrity_check`、preview RGBA SHA、破損後 `sameWorkspace()` |
| **I7** | v1 / v2 JSON / ZIP を同一「開く」から移行、非表示セル・音声・3D 含む ZIP 再保存 | 旧情報と新シーン全往復、ページ間可変画素独立 | 旧ファイル SHA 不変、全ページ・マスク・編集 JSON・素材 raw SHA 一致 |
| **I8** | ZIP 1 タイル改変/欠落、末尾切断、重複パス、異常展開長、未知必須 codec、遅延競合 | 破損位置特定、現行作品・直前ページ・履歴保全 | エラーコードとパス照合、古い非同期要求 `false`、新編集 SHA 不変 |
| **I9** | 32/64 ページ 4K（白紙・重複・乱数 3 系統）、保存途中 quota/取消/タブ終了 | 作業バッファ有界、次回は最後の完了世代を開く | Pool A 所有バッファ ≤128 MiB、未表示ページ読取 0、重複タイル 1 回格納、ZIP64 4 GiB 超読取 |
| **I10** | 保存中編集、並行別作品読込、同出力へ再保存 | 各ファイルは単一 revision、遅い完了が新世代を巻き戻さない | revision 毎 manifest SHA・世代ポインタ・dirty flag・再読込画素照合 |
