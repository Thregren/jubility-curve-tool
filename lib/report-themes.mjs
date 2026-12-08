// Theme IDs, labels and palette colors match the chart viewer's 0.7.43 source.
// The figures and CSS patterns are specific to this report.
export const DEFAULT_THEME = 'jubeat';

const palette = {
  //                Background  Surface    Raised     Border     Text       Muted      Accent     Motif / swatch
  jubeat:         ['#070f20', '#0b1930', '#122640', '#2d4a69', '#eef7ff', '#a4bad0', '#90ccff', '#60b3ff'],
  default:        ['#07090f', '#11151e', '#171c28', '#252c3c', '#e6ebf5', '#a4adc0', '#ffb020', '#ffb020'],
  ripples:        ['#f4fbf8', '#effaf6', '#e2f4ed', '#b9dcd1', '#193e37', '#526e67', '#08755f', '#1c9478'],
  knit:           ['#fffdf5', '#ffffff', '#ffefaf', '#c5ad5b', '#202124', '#5c5134', '#684900', '#ffca00'],
  copious:        ['#080e24', '#101b39', '#192848', '#35486d', '#f2f4ff', '#aebbd4', '#b6d4ff', '#7dabf3'],
  saucer:         ['#fafafa', '#f5f5f5', '#e9ebec', '#ced2d5', '#202529', '#5c646a', '#373e43', '#505a5f'],
  fulfill:        ['#0b0b0d', '#141416', '#222226', '#43434a', '#f7f7f7', '#bebec4', '#f2f2f4', '#9c9ca3'],
  prop:           ['#fff2f8', '#fffafd', '#f9e6ef', '#e3c1d3', '#392333', '#735569', '#a62c69', '#a62c69'],
  qubell:         ['#eaf5fb', '#f8fcff', '#e1f1fa', '#b6d1e1', '#17374a', '#536f80', '#1a6497', '#247baf'],
  clan:           ['#101114', '#191b20', '#25272e', '#40434c', '#eff1f4', '#a1a7b3', '#76d9ed', '#5cbfd6'],
  festo:          ['#fff7d3', '#fffcef', '#fff0b1', '#dfca84', '#3a301b', '#71613d', '#825300', '#be8b18'],
  ave:            ['#101d20', '#18282a', '#243739', '#486164', '#eaf5f3', '#aec6c2', '#7ce3d7', '#4cd3c2'],
  beyond:         ['#211713', '#2a1e18', '#3c2a21', '#6a4b3a', '#fff0df', '#c7ac97', '#ffc888', '#e1974f'],
  jubeat2020:     ['#f2fcf9', '#fbfffd', '#e1f8f1', '#b0dbd0', '#1c4143', '#537476', '#146e65', '#27a28b'],
};

export const THEMES = [
  { id: 'jubeat', label: '初代', dark: true },
  { id: 'default', label: '黑黄', dark: true },
  { id: 'ripples', label: 'ripples' },
  { id: 'knit', label: 'knit' },
  { id: 'copious', label: 'copious', dark: true },
  { id: 'saucer', label: 'saucer' },
  { id: 'fulfill', label: 'saucer fulfill', dark: true },
  { id: 'prop', label: 'prop' },
  { id: 'qubell', label: 'Qubell' },
  { id: 'clan', label: 'clan', dark: true },
  { id: 'festo', label: 'festo' },
  { id: 'ave', label: 'Ave', dark: true },
  { id: 'beyond', label: 'beyond the Ave', dark: true },
  { id: 'jubeat2020', label: '音乐魔方' },
];

export function reportThemeCss() {
  const tokens = ['bg', 'paper', 'surface', 'hair', 'ink', 'ink3', 'accent', 'glow'];
  return THEMES.map(({ id, dark }) => {
    const themeTokens = tokens.map((name, i) => '--' + name + ':' + palette[id][i]).join(';');
    return `[data-theme="${id}"], [data-theme-preview="${id}"] {${themeTokens};color-scheme:${dark ? 'dark' : 'light'};}`;
  }).join('\n') + '\n' + `
    :is(${THEMES.filter((theme) => theme.dark).map(({ id }) => `:root[data-theme="${id}"]`).join(',')}) {
      --green: #83dab4; --rust: #ffbc78; --red: #ffa6a9;
    }`;
}

// ---------- 给图片导出器（chart.mjs / poster.mjs）用的调色板展开 ----------
//
// 页面靠 CSS 变量上色，图片靠写死的字符串上色：这里把 8 个 token 展开成同一套语义，
// 出图才和网页里的主题对得上。映射沿用 report.css 现成的公式：
//   --ink2  = ink 76% + ink3        --grid = hair 65% + paper

const TOKEN_NAMES = ['bg', 'paper', 'surface', 'hair', 'ink', 'ink3', 'accent', 'glow'];

function clampByte(v) {
  return Math.min(255, Math.max(0, Math.round(v)));
}

export function hexToRgb(hex) {
  const s = String(hex || '').replace('#', '').trim();
  const full = s.length === 3 ? s.split('').map((c) => c + c).join('') : s;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) || 0);
}

function rgbToHex(rgb) {
  return '#' + rgb.map((v) => clampByte(v).toString(16).padStart(2, '0')).join('');
}

// t = b 的占比（0 → a，1 → b）
export function mix(a, b, t) {
  const A = hexToRgb(a);
  const B = hexToRgb(b);
  return rgbToHex([0, 1, 2].map((i) => A[i] * (1 - t) + B[i] * t));
}

// 相对亮度（sRGB → 线性），只用来判断「这上面该放深字还是浅字」。
export function luma(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

// 放在 hex 底色上读得清的文字色
export function onColor(hex) {
  return luma(hex) > 0.45 ? '#0a1220' : '#f7fbff';
}

function channelGap(a, b) {
  const A = hexToRgb(a);
  const B = hexToRgb(b);
  return Math.max(Math.abs(A[0] - B[0]), Math.abs(A[1] - B[1]), Math.abs(A[2] - B[2]));
}

// 有的主题 accent 和 glow 是同一个颜色（default / prop），两根柱子/两个图例挨着会分不清，
// 这时把 glow 往黑或白推一档（取离 accent 更远的那边），保持「主色 / 副色」的层次。
// 阈值取得很小：像 saucer 那种同色系但明度差一截的，直接用原色就够区分了。
function distinct(color, against) {
  if (channelGap(color, against) >= 16) return color;
  const white = mix(color, '#ffffff', 0.35);
  const black = mix(color, '#000000', 0.35);
  return channelGap(white, against) >= channelGap(black, against) ? white : black;
}

// id → { id, label, dark, bg, paper, surface, hair, ink, ink3, accent, glow }
// 未知 id 静默回落到 DEFAULT_THEME（CLI 那边会先校验并报错，这里只是兜底）。
export function themePalette(id) {
  const theme = THEMES.find((t) => t.id === id) || THEMES.find((t) => t.id === DEFAULT_THEME) || THEMES[0];
  const values = palette[theme.id];
  const out = { id: theme.id, label: theme.label, dark: !!theme.dark };
  TOKEN_NAMES.forEach((name, i) => { out[name] = values[i]; });
  return out;
}

export function themeList() {
  return THEMES.map(({ id, label, dark }) => ({ id, label, dark: !!dark }));
}

// id → 出图用的整套画笔（chart.mjs / poster.mjs 共用）
//
//   paper/bg/rule/grid/ink/ink2/ink3/accent/glow   版式底色与文字
//   pick/green/rust/red/gold                       语义色（判定、难度、分池切换）
//   heroStart/heroEnd/heroInk/…                    顶部英雄区（**永远深色**，浅色主题也不变，
//                                                  免得出现「浅底浅字」）
//   trendA/trendB/barMuted/grades/heat*            曲线填充、条带、成绩堆叠、热力格
export function themePaint(id) {
  const p = themePalette(id);
  const dark = p.dark;
  // 语义色：浅色主题用原来的深色，深色主题提亮（与 report.css 的深色覆盖一致）
  const green = dark ? '#83dab4' : '#007963';
  const rust = dark ? '#ffbc78' : '#a65317';
  const red = dark ? '#ffa6a9' : '#a2364a';
  const gold = dark ? '#ffd08a' : '#86631d';

  // 英雄区：深色主题沿着自己的底色压暗，浅色主题沿着自己的 accent 压暗，都收进深色区间，
  // 于是近白的文字在任何主题上都有对比度（浅色主题的 accent 都是深色，压暗后更深）。
  const heroBase = dark ? mix(p.bg, '#05080f', 0.45) : mix(p.accent, '#05080f', 0.72);
  const heroStart = mix(heroBase, p.accent, dark ? 0.18 : 0.1);
  const heroEnd = mix(heroBase, p.accent, dark ? 0.42 : 0.26);
  const heroInk = mix('#ffffff', p.accent, 0.06);

  const grades = (dark ? [0, 0.2, 0.42, 0.62, 0.74] : [0, 0.22, 0.45, 0.68, 0.86])
    .map((t) => mix(p.accent, p.paper, t));

  return {
    id: p.id,
    label: p.label,
    dark,
    bg: p.bg,
    paper: p.paper,
    surface: p.surface,
    hair: p.hair,
    ink: p.ink,
    ink2: mix(p.ink, p.ink3, 0.76),          // 同 report.css 的 --ink2
    ink3: p.ink3,
    rule: p.hair,
    grid: mix(p.hair, p.paper, 0.65),        // 同 report.css 的 --grid
    accent: p.accent,
    glow: p.glow,
    pick: distinct(p.glow, p.accent),
    green,
    rust,
    red,
    gold,
    heroStart,
    heroEnd,
    heroInk,
    heroSub: mix(heroInk, heroBase, 0.3),
    heroSub2: mix(heroInk, heroBase, 0.2),
    heroRule: mix(heroInk, heroBase, 0.62),
    heroPos: '#a0f5dd',                      // 「较首日 +x」的薄荷绿，深底上一直读得清
    heroPool: mix(p.accent, heroInk, 0.55),  // 英雄区里的 COMMON 标签
    avatarBg: mix(heroBase, heroInk, 0.18),
    avatarRing: mix(heroBase, heroInk, 0.45),
    trendA: mix(p.accent, p.paper, dark ? 0.58 : 0.7),
    trendB: mix(p.accent, p.paper, dark ? 0.88 : 0.93),
    barMuted: mix(p.accent, p.paper, 0.55),
    grades,
    heatEmpty: mix(p.paper, p.hair, 0.3),
    heatRgb: hexToRgb(p.accent).join(','),
    heatInk: onColor(p.accent),
  };
}
