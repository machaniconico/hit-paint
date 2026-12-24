// 5x7 font data for printable ASCII U+0020..U+007E, in code-point order.
// Each glyph is one seven-character literal, one character per row.
// A row value 0..31 is encoded as printable ASCII code 48+value ('0'..'O').
const GLYPH_DATA =
  '0000000' + // 0x20 space
  '4444404' + // 0x21 !
  ':::0000' + // 0x22 "
  '::O:O::' + // 0x23 #
  '4?D>5N4' + // 0x24 $
  'HI248C3' + // 0x25 %
  '<BD8EB=' + // 0x26 &
  '4480000' + // 0x27 apostrophe
  '2488842' + // 0x28 (
  '8422248' + // 0x29 )
  '04E>E40' + // 0x2a *
  '044O440' + // 0x2b +
  '0000448' + // 0x2c ,
  '000O000' + // 0x2d -
  '0000044' + // 0x2e .
  '122488@' + // 0x2f /
  '>ACEIA>' + // 0x30 0
  '4<4444>' + // 0x31 1
  '>A1248O' + // 0x32 2
  'N11>11N' + // 0x33 3
  '26:BO22' + // 0x34 4
  'O@@N11N' + // 0x35 5
  '68@NAA>' + // 0x36 6
  'O124888' + // 0x37 7
  '>AA>AA>' + // 0x38 8
  '>AA?12<' + // 0x39 9
  '0440440' + // 0x3a :
  '0440448' + // 0x3b ;
  '248@842' + // 0x3c <
  '00O0O00' + // 0x3d =
  '8421248' + // 0x3e >
  '>A12404' + // 0x3f ?
  '>A1=EE>' + // 0x40 @
  '>AAOAAA' + // 0x41 A
  'NAANAAN' + // 0x42 B
  '>A@@@A>' + // 0x43 C
  'NAAAAAN' + // 0x44 D
  'O@@N@@O' + // 0x45 E
  'O@@N@@@' + // 0x46 F
  '>A@GAA>' + // 0x47 G
  'AAAOAAA' + // 0x48 H
  '>44444>' + // 0x49 I
  '72222B<' + // 0x4a J
  'ABDHDBA' + // 0x4b K
  '@@@@@@O' + // 0x4c L
  'AKEEAAA' + // 0x4d M
  'AAIECAA' + // 0x4e N
  '>AAAAA>' + // 0x4f O
  'NAAN@@@' + // 0x50 P
  '>AAAEB=' + // 0x51 Q
  'NAANDBA' + // 0x52 R
  '?@@>11N' + // 0x53 S
  'O444444' + // 0x54 T
  'AAAAAA>' + // 0x55 U
  'AAAAA:4' + // 0x56 V
  'AAAEEE:' + // 0x57 W
  'AA:4:AA' + // 0x58 X
  'AA:4444' + // 0x59 Y
  'O1248@O' + // 0x5a Z
  '>88888>' + // 0x5b [
  '@884221' + // 0x5c backslash
  '>22222>' + // 0x5d ]
  '4:A0000' + // 0x5e ^
  '000000O' + // 0x5f _
  '8420000' + // 0x60 `
  '00>1?A?' + // 0x61 a
  '@@FIAAN' + // 0x62 b
  '00>A@A>' + // 0x63 c
  '11=CAA?' + // 0x64 d
  '00>AO@>' + // 0x65 e
  '698L888' + // 0x66 f
  '00?A?1>' + // 0x67 g
  '@@FIAAA' + // 0x68 h
  '40<444>' + // 0x69 i
  '20622B<' + // 0x6a j
  '@@BDHDB' + // 0x6b k
  '<44444>' + // 0x6c l
  '00JEEEE' + // 0x6d m
  '00FIAAA' + // 0x6e n
  '00>AAA>' + // 0x6f o
  '00NAN@@' + // 0x70 p
  '00=C?11' + // 0x71 q
  '00FI@@@' + // 0x72 r
  '00?@>1N' + // 0x73 s
  '88L8896' + // 0x74 t
  '00AAAC=' + // 0x75 u
  '00AAA:4' + // 0x76 v
  '00AAEE:' + // 0x77 w
  '00A:4:A' + // 0x78 x
  '00AA?1>' + // 0x79 y
  '00O248O' + // 0x7a z
  '2448442' + // 0x7b {
  '4440444' + // 0x7c |
  '8442448' + // 0x7d }
  '008E200'; // 0x7e ~

export function glyph(ch: string): number[] {
  const code = ch.length > 0 ? ch.charCodeAt(0) : 0x20;
  const offset = code > 0x20 && code <= 0x7e ? (code - 0x20) * 7 : 0;
  const rows: number[] = [];
  for (let i = 0; i < 7; i++) rows.push(GLYPH_DATA.charCodeAt(offset + i) - 48);
  return rows;
}

/**
 * 5x7 ビットマップに収録済みの文字か。
 * glyph() は未収録を SPACE に落とすため、呼び出し側はこれで「収録済み ASCII」と
 * 「ネイティブフォントへ委ねるべき文字」を区別できる。サロゲートペアは未収録扱い。
 */
export function hasGlyph(ch: string): boolean {
  if (ch.length === 0) return false;
  const code = ch.charCodeAt(0);
  return code >= 0x20 && code <= 0x7e;
}
