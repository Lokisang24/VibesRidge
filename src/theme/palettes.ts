export type PaletteId =
  | 'deep-teal-coral'
  | 'black-champagne-gold'
  | 'forest-emerald'
  | 'midnight-electric-purple';

export type AppearanceMode = 'light' | 'dark' | 'system';
export type ResolvedAppearance = 'light' | 'dark';
export type ThemeSelection = 'auto' | PaletteId;

export interface ThemeVariantTokens {
  pageBg: string;
  surfacePrimary: string;
  surfaceSecondary: string;
  surfaceElevated: string;
  navBg: string;
  navCtaBg: string;
  navCtaFg: string;
  navCtaHover: string;
  textPrimary: string;
  textSecondary: string;
  textMuted: string;
  brandPrimary: string;
  brandPrimaryHover: string;
  brandAccent: string;
  accessibleAccentText: string;
  accentSurface: string;
  accentSurfaceText: string;
  btnPrimaryBg: string;
  btnPrimaryFg: string;
  btnPrimaryHover: string;
  btnPrimaryPressed: string;
  btnDisabledBg: string;
  btnDisabledFg: string;
  border: string;
  inputBorder: string;
  divider: string;
  focusRing: string;
  navActive: string;
  overlay: string;
  shadow: string;
  gridLine: string;
}

export interface FunctionalStatusTokens {
  successFg: string;
  successBg: string;
  successBorder: string;
  successSolidBg: string;
  successSolidFg: string;
  warningFg: string;
  warningBg: string;
  warningBorder: string;
  warningSolidBg: string;
  warningSolidFg: string;
  errorFg: string;
  errorBg: string;
  errorBorder: string;
  errorSolidBg: string;
  errorSolidFg: string;
  infoFg: string;
  infoBg: string;
  infoBorder: string;
  infoSolidBg: string;
  infoSolidFg: string;
}

export interface PaletteDefinition {
  id: PaletteId;
  name: string;
  personality: string;
  swatches: [string, string, string];
  light: ThemeVariantTokens;
  dark: ThemeVariantTokens;
}

export const DEFAULT_PALETTE_ID: PaletteId = 'deep-teal-coral';

export const PALETTE_ROTATION_ORDER: readonly PaletteId[] = [
  'deep-teal-coral',
  'black-champagne-gold',
  'forest-emerald',
  'midnight-electric-purple',
] as const;

export const ROTATION_INTERVAL_MS = 4 * 60 * 1000; // 240,000 ms (4 minutes)
export const FULL_CYCLE_MS = ROTATION_INTERVAL_MS * PALETTE_ROTATION_ORDER.length; // 960,000 ms (16 minutes)

export const FUNCTIONAL_TOKENS: Record<ResolvedAppearance, FunctionalStatusTokens> = {
  light: {
    successFg: '#15803D',
    successBg: '#F0FDF4',
    successBorder: '#86EFAC',
    successSolidBg: '#15803D',
    successSolidFg: '#FFFFFF',
    warningFg: '#B45309',
    warningBg: '#FFFBEB',
    warningBorder: '#FCD34D',
    warningSolidBg: '#B45309',
    warningSolidFg: '#FFFFFF',
    errorFg: '#DC2626',
    errorBg: '#FFF8F8',
    errorBorder: '#FCA5A5',
    errorSolidBg: '#DC2626',
    errorSolidFg: '#FFFFFF',
    infoFg: '#2563EB',
    infoBg: '#EFF6FF',
    infoBorder: '#93C5FD',
    infoSolidBg: '#2563EB',
    infoSolidFg: '#FFFFFF',
  },
  dark: {
    successFg: '#4ADE80',
    successBg: '#0E291D',
    successBorder: '#22C55E',
    successSolidBg: '#15803D',
    successSolidFg: '#FFFFFF',
    warningFg: '#FBBF24',
    warningBg: '#302009',
    warningBorder: '#F59E0B',
    warningSolidBg: '#B45309',
    warningSolidFg: '#FFFFFF',
    errorFg: '#F87171',
    errorBg: '#331217',
    errorBorder: '#EF4444',
    errorSolidBg: '#DC2626',
    errorSolidFg: '#FFFFFF',
    infoFg: '#60A5FA',
    infoBg: '#11223D',
    infoBorder: '#3B82F6',
    infoSolidBg: '#2563EB',
    infoSolidFg: '#FFFFFF',
  },
};

export const PALETTES: Record<PaletteId, PaletteDefinition> = {
  'deep-teal-coral': {
    id: 'deep-teal-coral',
    name: 'Deep Teal & Coral',
    personality: 'Professional, adventurous, energetic, balanced and contemporary',
    swatches: ['#12343B', '#E76F51', '#FCE5DC'],
    light: {
      pageBg: '#F5F9F9',
      surfacePrimary: '#FFFFFF',
      surfaceSecondary: '#EFF5F5',
      surfaceElevated: '#FFFFFF',
      navBg: '#FFFFFF',
      navCtaBg: '#12343B',
      navCtaFg: '#FFFFFF',
      navCtaHover: '#1B4A54',
      textPrimary: '#12343B',
      textSecondary: '#52666B',
      textMuted: '#586D72',
      brandPrimary: '#12343B',
      brandPrimaryHover: '#1B4A54',
      brandAccent: '#E76F51',
      accessibleAccentText: '#B34029',
      accentSurface: '#FCE5DC',
      accentSurfaceText: '#B34029',
      btnPrimaryBg: '#E76F51',
      btnPrimaryFg: '#141414',
      btnPrimaryHover: '#EE8064',
      btnPrimaryPressed: '#D75A3C',
      btnDisabledBg: '#E6EEEE',
      btnDisabledFg: '#586D72',
      border: '#D4E1E3',
      inputBorder: '#72898E',
      divider: '#DFEAEC',
      focusRing: '#12343B',
      navActive: '#B34029',
      overlay: 'rgba(18, 52, 59, 0.58)',
      shadow: '0 1px 2px rgba(18, 52, 59, 0.06)',
      gridLine: 'rgba(18, 52, 59, 0.06)',
    },
    dark: {
      pageBg: '#101F23',
      surfacePrimary: '#192E34',
      surfaceSecondary: '#14262B',
      surfaceElevated: '#223D43',
      navBg: '#192E34',
      navCtaBg: '#FF967A',
      navCtaFg: '#141414',
      navCtaHover: '#FFA890',
      textPrimary: '#F4F7F7',
      textSecondary: '#B6C8CC',
      textMuted: '#9AB1B6',
      brandPrimary: '#F4F7F7',
      brandPrimaryHover: '#FFFFFF',
      brandAccent: '#FF967A',
      accessibleAccentText: '#FF967A',
      accentSurface: '#392923',
      accentSurfaceText: '#FF967A',
      btnPrimaryBg: '#FF967A',
      btnPrimaryFg: '#141414',
      btnPrimaryHover: '#FFA890',
      btnPrimaryPressed: '#F38164',
      btnDisabledBg: '#1D3238',
      btnDisabledFg: '#8DA5AA',
      border: '#345057',
      inputBorder: '#688890',
      divider: '#2B444B',
      focusRing: '#FF967A',
      navActive: '#FF967A',
      overlay: 'rgba(6, 14, 16, 0.78)',
      shadow: '0 1px 3px rgba(0, 0, 0, 0.35)',
      gridLine: 'rgba(244, 247, 247, 0.06)',
    },
  },
  'black-champagne-gold': {
    id: 'black-champagne-gold',
    name: 'Black & Champagne Gold',
    personality: 'Luxurious, exclusive, sophisticated, formal and premium',
    swatches: ['#141414', '#C6A15B', '#F3E8D2'],
    light: {
      pageBg: '#FAF9F6',
      surfacePrimary: '#FFFFFF',
      surfaceSecondary: '#F3F1EC',
      surfaceElevated: '#FFFFFF',
      navBg: '#FFFFFF',
      navCtaBg: '#141414',
      navCtaFg: '#FFFFFF',
      navCtaHover: '#2B2B2B',
      textPrimary: '#141414',
      textSecondary: '#606060',
      textMuted: '#63625F',
      brandPrimary: '#141414',
      brandPrimaryHover: '#2B2B2B',
      brandAccent: '#C6A15B',
      // Adjusted from #89651F (4.38:1 on #F3E8D2) to #825F1C (4.80:1 on #F3E8D2, 5.83:1 on #FFFFFF) for WCAG 2.2 AA compliance
      accessibleAccentText: '#825F1C',
      accentSurface: '#F3E8D2',
      accentSurfaceText: '#825F1C',
      btnPrimaryBg: '#C6A15B',
      btnPrimaryFg: '#141414',
      btnPrimaryHover: '#B7914A',
      btnPrimaryPressed: '#A37E3A',
      btnDisabledBg: '#ECEAE4',
      btnDisabledFg: '#63625F',
      border: '#E3DFD7',
      inputBorder: '#827F77',
      divider: '#EAE7E0',
      focusRing: '#141414',
      navActive: '#825F1C',
      overlay: 'rgba(16, 16, 16, 0.60)',
      shadow: '0 1px 2px rgba(20, 20, 20, 0.06)',
      gridLine: 'rgba(20, 20, 20, 0.055)',
    },
    dark: {
      pageBg: '#101010',
      surfacePrimary: '#1E1E1E',
      surfaceSecondary: '#161616',
      surfaceElevated: '#292929',
      navBg: '#1E1E1E',
      navCtaBg: '#E2C17F',
      navCtaFg: '#141414',
      navCtaHover: '#EBCF95',
      textPrimary: '#F5F2EA',
      textSecondary: '#BFBAB0',
      textMuted: '#A5A096',
      brandPrimary: '#F5F2EA',
      brandPrimaryHover: '#FFFFFF',
      brandAccent: '#E2C17F',
      accessibleAccentText: '#E2C17F',
      accentSurface: '#342B1D',
      accentSurfaceText: '#E2C17F',
      btnPrimaryBg: '#E2C17F',
      btnPrimaryFg: '#141414',
      btnPrimaryHover: '#EBCF95',
      btnPrimaryPressed: '#D3B06B',
      btnDisabledBg: '#262626',
      btnDisabledFg: '#99948B',
      border: '#454039',
      inputBorder: '#7B756C',
      divider: '#322E29',
      focusRing: '#E2C17F',
      navActive: '#E2C17F',
      overlay: 'rgba(0, 0, 0, 0.78)',
      shadow: '0 1px 3px rgba(0, 0, 0, 0.38)',
      gridLine: 'rgba(245, 242, 234, 0.055)',
    },
  },
  'forest-emerald': {
    id: 'forest-emerald',
    name: 'Forest & Emerald',
    personality: 'Natural, refreshing, adventurous, trustworthy and sophisticated',
    swatches: ['#102D26', '#087F5B', '#DDF5E8'],
    light: {
      pageBg: '#F5F8F6',
      surfacePrimary: '#FFFFFF',
      surfaceSecondary: '#ECF2EE',
      surfaceElevated: '#FFFFFF',
      navBg: '#FFFFFF',
      navCtaBg: '#102D26',
      navCtaFg: '#FFFFFF',
      navCtaHover: '#194439',
      textPrimary: '#102D26',
      textSecondary: '#52665D',
      textMuted: '#556A61',
      brandPrimary: '#102D26',
      brandPrimaryHover: '#194439',
      brandAccent: '#087F5B',
      // Adjusted from #087F5B (4.36:1 on #DDF5E8) to #067352 (5.11:1 on #DDF5E8, 5.86:1 on #FFFFFF) for WCAG 2.2 AA compliance
      accessibleAccentText: '#067352',
      accentSurface: '#DDF5E8',
      accentSurfaceText: '#067352',
      btnPrimaryBg: '#087F5B',
      btnPrimaryFg: '#FFFFFF',
      btnPrimaryHover: '#076E4F',
      btnPrimaryPressed: '#065C42',
      btnDisabledBg: '#E6ECE8',
      btnDisabledFg: '#556A61',
      border: '#D3E0D8',
      inputBorder: '#71887D',
      divider: '#DEE8E2',
      focusRing: '#102D26',
      navActive: '#067352',
      overlay: 'rgba(16, 45, 38, 0.58)',
      shadow: '0 1px 2px rgba(16, 45, 38, 0.06)',
      gridLine: 'rgba(16, 45, 38, 0.055)',
    },
    dark: {
      pageBg: '#0C1B16',
      surfacePrimary: '#142B23',
      surfaceSecondary: '#10231C',
      surfaceElevated: '#1D382E',
      navBg: '#142B23',
      navCtaBg: '#52D6A1',
      navCtaFg: '#102D26',
      navCtaHover: '#6EE0B2',
      textPrimary: '#EDF7F1',
      textSecondary: '#B3C9BD',
      textMuted: '#98B2A4',
      brandPrimary: '#EDF7F1',
      brandPrimaryHover: '#FFFFFF',
      brandAccent: '#52D6A1',
      accessibleAccentText: '#52D6A1',
      accentSurface: '#193D2D',
      accentSurfaceText: '#52D6A1',
      btnPrimaryBg: '#52D6A1',
      btnPrimaryFg: '#102D26',
      btnPrimaryHover: '#6EE0B2',
      btnPrimaryPressed: '#3EC28E',
      btnDisabledBg: '#1B332A',
      btnDisabledFg: '#8AA597',
      border: '#305043',
      inputBorder: '#65887A',
      divider: '#254136',
      focusRing: '#52D6A1',
      navActive: '#52D6A1',
      overlay: 'rgba(6, 14, 11, 0.78)',
      shadow: '0 1px 3px rgba(0, 0, 0, 0.36)',
      gridLine: 'rgba(237, 247, 241, 0.055)',
    },
  },
  'midnight-electric-purple': {
    id: 'midnight-electric-purple',
    name: 'Midnight & Electric Purple',
    personality: 'Modern, energetic, youthful, innovative and entertainment-focused',
    swatches: ['#10121C', '#6938D3', '#E8DBFF'],
    light: {
      pageBg: '#F8F7FC',
      surfacePrimary: '#FFFFFF',
      surfaceSecondary: '#F0EEF8',
      surfaceElevated: '#FFFFFF',
      navBg: '#FFFFFF',
      navCtaBg: '#10121C',
      navCtaFg: '#FFFFFF',
      navCtaHover: '#22263A',
      textPrimary: '#10121C',
      textSecondary: '#626477',
      textMuted: '#606275',
      brandPrimary: '#10121C',
      brandPrimaryHover: '#22263A',
      brandAccent: '#6938D3',
      accessibleAccentText: '#6938D3',
      accentSurface: '#E8DBFF',
      accentSurfaceText: '#6938D3',
      btnPrimaryBg: '#6938D3',
      btnPrimaryFg: '#FFFFFF',
      btnPrimaryHover: '#5A2EC0',
      btnPrimaryPressed: '#4C24A8',
      btnDisabledBg: '#EAE8F2',
      btnDisabledFg: '#606275',
      border: '#DDD9EA',
      inputBorder: '#858299',
      divider: '#E5E2F0',
      focusRing: '#6938D3',
      navActive: '#6938D3',
      overlay: 'rgba(16, 18, 28, 0.60)',
      shadow: '0 1px 2px rgba(16, 18, 28, 0.06)',
      gridLine: 'rgba(16, 18, 28, 0.055)',
    },
    dark: {
      pageBg: '#10101B',
      surfacePrimary: '#1D1B2C',
      surfaceSecondary: '#161424',
      surfaceElevated: '#28253B',
      navBg: '#1D1B2C',
      navCtaBg: '#BA9AFF',
      navCtaFg: '#10121C',
      navCtaHover: '#C9B0FF',
      textPrimary: '#F5F3FA',
      textSecondary: '#BDB8CE',
      textMuted: '#A49EB8',
      brandPrimary: '#F5F3FA',
      brandPrimaryHover: '#FFFFFF',
      brandAccent: '#BA9AFF',
      accessibleAccentText: '#BA9AFF',
      accentSurface: '#30234B',
      accentSurfaceText: '#BA9AFF',
      btnPrimaryBg: '#BA9AFF',
      btnPrimaryFg: '#10121C',
      btnPrimaryHover: '#C9B0FF',
      btnPrimaryPressed: '#A782FA',
      btnDisabledBg: '#252236',
      btnDisabledFg: '#948EA8',
      border: '#413951',
      inputBorder: '#78708B',
      divider: '#322C42',
      focusRing: '#BA9AFF',
      navActive: '#BA9AFF',
      overlay: 'rgba(8, 8, 16, 0.78)',
      shadow: '0 1px 3px rgba(0, 0, 0, 0.38)',
      gridLine: 'rgba(245, 243, 250, 0.06)',
    },
  },
};

export function getPaletteVariantTokens(
  paletteId: PaletteId,
  mode: ResolvedAppearance
): ThemeVariantTokens {
  const palette = PALETTES[paletteId] ?? PALETTES[DEFAULT_PALETTE_ID];
  return palette[mode];
}
