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
