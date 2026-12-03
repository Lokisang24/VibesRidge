import {
  DEFAULT_PALETTE_ID,
  FUNCTIONAL_TOKENS,
  PALETTES,
  PALETTE_ROTATION_ORDER,
  ROTATION_INTERVAL_MS,
  getPaletteVariantTokens,
  type AppearanceMode,
  type PaletteId,
  type ResolvedAppearance,
  type ThemeSelection,
} from './palettes.ts';

export const THEME_STORAGE_KEY = 'vibesridge_theme_preferences_v1';

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export interface PersistedThemePreferences {
  appearanceMode: AppearanceMode;
  themeSelection: ThemeSelection;
  anchorTimestamp: number;
}

const VALID_APPEARANCE_MODES = new Set<AppearanceMode>(['light', 'dark', 'system']);
const VALID_PALETTE_IDS = new Set<PaletteId>(PALETTE_ROTATION_ORDER);

export function isValidPaletteId(value: unknown): value is PaletteId {
  return typeof value === 'string' && VALID_PALETTE_IDS.has(value as PaletteId);
}

export function isValidAppearanceMode(value: unknown): value is AppearanceMode {
  return typeof value === 'string' && VALID_APPEARANCE_MODES.has(value as AppearanceMode);
}

export function isValidThemeSelection(value: unknown): value is ThemeSelection {
  return value === 'auto' || isValidPaletteId(value);
}

export function getDefaultStorage(): StorageLike | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      return window.localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

export function loadThemePreferences(
  storage: StorageLike | null = getDefaultStorage(),
  now: number = Date.now()
): PersistedThemePreferences {
  const fallback: PersistedThemePreferences = {
    appearanceMode: 'system',
    themeSelection: 'auto',
    anchorTimestamp: now,
  };

  if (!storage) {
    return fallback;
  }

  try {
    const raw = storage.getItem(THEME_STORAGE_KEY);
    if (!raw) {
      saveThemePreferences(fallback, storage);
      return fallback;
    }

    const parsed = JSON.parse(raw) as Partial<PersistedThemePreferences> | null;
    if (!parsed || typeof parsed !== 'object') {
      saveThemePreferences(fallback, storage);
      return fallback;
    }

    const appearanceMode = isValidAppearanceMode(parsed.appearanceMode)
      ? parsed.appearanceMode
      : fallback.appearanceMode;

    const themeSelection = isValidThemeSelection(parsed.themeSelection)
      ? parsed.themeSelection
      : fallback.themeSelection;

    const validAnchor =
      typeof parsed.anchorTimestamp === 'number' &&
      Number.isFinite(parsed.anchorTimestamp) &&
      parsed.anchorTimestamp >= 0 &&
      parsed.anchorTimestamp <= now;

    const anchorTimestamp = validAnchor ? parsed.anchorTimestamp! : now;

    const normalized: PersistedThemePreferences = {
      appearanceMode,
      themeSelection,
      anchorTimestamp,
    };

    if (
      normalized.appearanceMode !== parsed.appearanceMode ||
      normalized.themeSelection !== parsed.themeSelection ||
      normalized.anchorTimestamp !== parsed.anchorTimestamp
    ) {
      saveThemePreferences(normalized, storage);
    }

    return normalized;
  } catch {
    saveThemePreferences(fallback, storage);
    return fallback;
  }
}

export function saveThemePreferences(
  prefs: PersistedThemePreferences,
  storage: StorageLike | null = getDefaultStorage()
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(THEME_STORAGE_KEY, JSON.stringify(prefs));
    return true;
  } catch {
    return false;
  }
}

export function computeActivePalette(
  themeSelection: ThemeSelection,
  anchorTimestamp: number,
  now: number = Date.now()
): PaletteId {
  if (themeSelection !== 'auto') {
    return isValidPaletteId(themeSelection) ? themeSelection : DEFAULT_PALETTE_ID;
  }

  const safeAnchor = Number.isFinite(anchorTimestamp) ? anchorTimestamp : now;
  const elapsed = Math.max(0, now - safeAnchor);
  const slot = Math.floor(elapsed / ROTATION_INTERVAL_MS) % PALETTE_ROTATION_ORDER.length;
  return PALETTE_ROTATION_ORDER[slot] ?? DEFAULT_PALETTE_ID;
}

export function getMsUntilNextRotation(
  anchorTimestamp: number,
  now: number = Date.now()
): number {
  const safeAnchor = Number.isFinite(anchorTimestamp) ? anchorTimestamp : now;
  const elapsed = Math.max(0, now - safeAnchor);
  const remainder = elapsed % ROTATION_INTERVAL_MS;
  return remainder === 0 ? ROTATION_INTERVAL_MS : ROTATION_INTERVAL_MS - remainder;
}

export function resolveAppearanceMode(
  mode: AppearanceMode,
  systemPrefersDark: boolean
): ResolvedAppearance {
  if (mode === 'light') return 'light';
  if (mode === 'dark') return 'dark';
  return systemPrefersDark ? 'dark' : 'light';
}

export function nextThemePreferencesOnAppearanceChange(
  current: PersistedThemePreferences,
  nextAppearanceMode: AppearanceMode
): PersistedThemePreferences {
  return {
    ...current,
    appearanceMode: isValidAppearanceMode(nextAppearanceMode) ? nextAppearanceMode : 'system',
  };
}

/**
 * Manual selection disables automatic rotation and locks to the chosen palette.
 * Re-enabling automatic rotation resets the rotation anchor to `now` so the
 * cycle resumes deterministically from Deep Teal & Coral (Minute 00-04) without
 * a sudden mid-slot jump.
 */
export function nextThemePreferencesOnSelectionChange(
  current: PersistedThemePreferences,
  nextSelection: ThemeSelection,
  now: number = Date.now()
): PersistedThemePreferences {
  const validSelection = isValidThemeSelection(nextSelection) ? nextSelection : 'auto';
  if (validSelection === 'auto') {
    return {
      ...current,
      themeSelection: 'auto',
      anchorTimestamp: current.themeSelection === 'auto' ? current.anchorTimestamp : now,
    };
  }
  return {
    ...current,
    themeSelection: validSelection,
  };
}

export function buildCssVariableMap(
  paletteId: PaletteId,
  resolvedAppearance: ResolvedAppearance
): Record<string, string> {
  const v = getPaletteVariantTokens(paletteId, resolvedAppearance);
  const f = FUNCTIONAL_TOKENS[resolvedAppearance];

  return {
    '--vr-page-bg': v.pageBg,
    '--vr-surface-primary': v.surfacePrimary,
    '--vr-surface-secondary': v.surfaceSecondary,
    '--vr-surface-elevated': v.surfaceElevated,
    '--vr-nav-bg': v.navBg,
    '--vr-nav-cta-bg': v.navCtaBg,
    '--vr-nav-cta-fg': v.navCtaFg,
    '--vr-nav-cta-hover': v.navCtaHover,
    '--vr-text-primary': v.textPrimary,
    '--vr-text-secondary': v.textSecondary,
    '--vr-text-muted': v.textMuted,
    '--vr-brand-primary': v.brandPrimary,
    '--vr-brand-primary-hover': v.brandPrimaryHover,
    '--vr-brand-accent': v.brandAccent,
    '--vr-accessible-accent-text': v.accessibleAccentText,
    '--vr-accent-surface': v.accentSurface,
    '--vr-accent-surface-text': v.accentSurfaceText,
    '--vr-btn-primary-bg': v.btnPrimaryBg,
    '--vr-btn-primary-fg': v.btnPrimaryFg,
    '--vr-btn-primary-hover': v.btnPrimaryHover,
    '--vr-btn-primary-pressed': v.btnPrimaryPressed,
    '--vr-btn-disabled-bg': v.btnDisabledBg,
    '--vr-btn-disabled-fg': v.btnDisabledFg,
    '--vr-border': v.border,
    '--vr-input-border': v.inputBorder,
    '--vr-divider': v.divider,
    '--vr-focus-ring': v.focusRing,
    '--vr-nav-active': v.navActive,
    '--vr-overlay': v.overlay,
    '--vr-shadow': v.shadow,
    '--vr-grid-line': v.gridLine,

    '--vr-success-fg': f.successFg,
    '--vr-success-bg': f.successBg,
    '--vr-success-border': f.successBorder,
    '--vr-success-solid-bg': f.successSolidBg,
    '--vr-success-solid-fg': f.successSolidFg,

    '--vr-warning-fg': f.warningFg,
    '--vr-warning-bg': f.warningBg,
    '--vr-warning-border': f.warningBorder,
    '--vr-warning-solid-bg': f.warningSolidBg,
    '--vr-warning-solid-fg': f.warningSolidFg,

    '--vr-error-fg': f.errorFg,
    '--vr-error-bg': f.errorBg,
    '--vr-error-border': f.errorBorder,
    '--vr-error-solid-bg': f.errorSolidBg,
    '--vr-error-solid-fg': f.errorSolidFg,

    '--vr-info-fg': f.infoFg,
    '--vr-info-bg': f.infoBg,
    '--vr-info-border': f.infoBorder,
    '--vr-info-solid-bg': f.infoSolidBg,
    '--vr-info-solid-fg': f.infoSolidFg,
  };
}

export function applyThemeToDocument(
  root: HTMLElement,
  paletteId: PaletteId,
  resolvedAppearance: ResolvedAppearance
): void {
  const safePalette = PALETTES[paletteId] ? paletteId : DEFAULT_PALETTE_ID;
  const vars = buildCssVariableMap(safePalette, resolvedAppearance);
  for (const [prop, val] of Object.entries(vars)) {
    root.style.setProperty(prop, val);
  }
  root.classList.toggle('dark', resolvedAppearance === 'dark');
  root.dataset.vrPalette = safePalette;
  root.dataset.vrMode = resolvedAppearance;
  root.style.colorScheme = resolvedAppearance;
}
