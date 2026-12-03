import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_PALETTE_ID,
  FULL_CYCLE_MS,
  FUNCTIONAL_TOKENS,
  PALETTES,
  PALETTE_ROTATION_ORDER,
  ROTATION_INTERVAL_MS,
  type PaletteId,
  type ResolvedAppearance,
} from '../src/theme/palettes.ts';
import {
  THEME_STORAGE_KEY,
  buildCssVariableMap,
  computeActivePalette,
  getMsUntilNextRotation,
  loadThemePreferences,
  nextThemePreferencesOnAppearanceChange,
  nextThemePreferencesOnSelectionChange,
  resolveAppearanceMode,
  saveThemePreferences,
  type StorageLike,
} from '../src/theme/engine.ts';

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & {
  store: Map<string, string>;
} {
  const store = new Map<string, string>(Object.entries(initial));
  return {
    store,
    getItem(key: string) {
      return store.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      store.set(key, value);
    },
  };
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace('#', '');
  assert.match(clean, /^[0-9a-fA-F]{6}$/, `Expected 6-digit hex colour, got ${hex}`);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const channels = hexToRgb(hex).map((v) => {
    const srgb = v / 255;
    return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe('VR-DTS: Rotation Engine, Persistence & State Resilience', () => {
  it('starts fresh installations with Deep Teal & Coral, System Default, and Automatic Rotation enabled', () => {
    const storage = createMemoryStorage();
    const now = 1_700_000_000_000;
    const prefs = loadThemePreferences(storage, now);

    assert.equal(prefs.appearanceMode, 'system');
    assert.equal(prefs.themeSelection, 'auto');
    assert.equal(prefs.anchorTimestamp, now);
    assert.equal(computeActivePalette(prefs.themeSelection, prefs.anchorTimestamp, now), DEFAULT_PALETTE_ID);
    assert.equal(DEFAULT_PALETTE_ID, 'deep-teal-coral');
    assert.ok(storage.getItem(THEME_STORAGE_KEY), 'Fresh preferences must be persisted');
  });

  it('rotates deterministically every 4 minutes (240,000 ms) through all 4 palettes and returns to Deep Teal & Coral at 16 minutes', () => {
    assert.equal(ROTATION_INTERVAL_MS, 240_000);
    assert.equal(FULL_CYCLE_MS, 960_000);
    assert.deepEqual(PALETTE_ROTATION_ORDER, [
      'deep-teal-coral',
      'black-champagne-gold',
      'forest-emerald',
      'midnight-electric-purple',
    ]);

    const anchor = 1_700_000_000_000;
    const min = 60_000;

    // Minute 00–04: Deep Teal & Coral
    assert.equal(computeActivePalette('auto', anchor, anchor), 'deep-teal-coral');
    assert.equal(computeActivePalette('auto', anchor, anchor + 4 * min - 1), 'deep-teal-coral');
    assert.equal(getMsUntilNextRotation(anchor, anchor + 4 * min - 1), 1);

    // Minute 04–08: Black & Champagne Gold
    assert.equal(computeActivePalette('auto', anchor, anchor + 4 * min), 'black-champagne-gold');
    assert.equal(getMsUntilNextRotation(anchor, anchor + 4 * min), ROTATION_INTERVAL_MS);
    assert.equal(computeActivePalette('auto', anchor, anchor + 8 * min - 1), 'black-champagne-gold');

    // Minute 08–12: Forest & Emerald
    assert.equal(computeActivePalette('auto', anchor, anchor + 8 * min), 'forest-emerald');
    assert.equal(computeActivePalette('auto', anchor, anchor + 12 * min - 1), 'forest-emerald');

    // Minute 12–16: Midnight & Electric Purple
    assert.equal(computeActivePalette('auto', anchor, anchor + 12 * min), 'midnight-electric-purple');
    assert.equal(computeActivePalette('auto', anchor, anchor + 16 * min - 1), 'midnight-electric-purple');

    // Minute 16–20: Returns to Deep Teal & Coral
    assert.equal(computeActivePalette('auto', anchor, anchor + 16 * min), 'deep-teal-coral');

    // Minute 20–24: Second cycle -> Black & Champagne Gold
    assert.equal(computeActivePalette('auto', anchor, anchor + 20 * min), 'black-champagne-gold');
  });

  it('reconciles elapsed wall-clock time accurately after extended background suspension or reopening', () => {
    const anchor = 1_700_000_000_000;
    const storage = createMemoryStorage();
    saveThemePreferences(
      {
        appearanceMode: 'dark',
        themeSelection: 'auto',
        anchorTimestamp: anchor,
      },
      storage
    );

    // Reopen 54 minutes later (13 full 4-minute intervals = 52m -> slot 13 % 4 = 1 -> black-champagne-gold)
    const resumedAt = anchor + 54 * 60_000;
    const reloaded = loadThemePreferences(storage, resumedAt);
    assert.equal(reloaded.appearanceMode, 'dark');
    assert.equal(reloaded.themeSelection, 'auto');
    assert.equal(reloaded.anchorTimestamp, anchor);
    assert.equal(
      computeActivePalette(reloaded.themeSelection, reloaded.anchorTimestamp, resumedAt),
      'black-champagne-gold'
    );
    assert.equal(getMsUntilNextRotation(reloaded.anchorTimestamp, resumedAt), 2 * 60_000);
  });

  it('disables automatic rotation when a fixed palette is chosen and re-enables cleanly from Deep Teal & Coral', () => {
    const t0 = 1_700_000_000_000;
    let prefs = loadThemePreferences(createMemoryStorage(), t0);

    // Choose a fixed palette
    prefs = nextThemePreferencesOnSelectionChange(prefs, 'forest-emerald', t0 + 30_000);
    assert.equal(prefs.themeSelection, 'forest-emerald');
    // Stays locked even 60 minutes later
    assert.equal(
      computeActivePalette(prefs.themeSelection, prefs.anchorTimestamp, t0 + 60 * 60_000),
      'forest-emerald'
    );

    // Selecting 'auto' while already 'auto' keeps anchorTimestamp stable; re-enabling after manual sets fresh anchor
    const reEnabledAt = t0 + 60 * 60_000;
    prefs = nextThemePreferencesOnSelectionChange(prefs, 'auto', reEnabledAt);
    assert.equal(prefs.themeSelection, 'auto');
    assert.equal(prefs.anchorTimestamp, reEnabledAt);
    assert.equal(computeActivePalette(prefs.themeSelection, prefs.anchorTimestamp, reEnabledAt), 'deep-teal-coral');
    assert.equal(
      computeActivePalette(prefs.themeSelection, prefs.anchorTimestamp, reEnabledAt + ROTATION_INTERVAL_MS),
      'black-champagne-gold'
    );

    // Re-selecting 'auto' while already auto does not reset anchor
    const unchanged = nextThemePreferencesOnSelectionChange(prefs, 'auto', reEnabledAt + 120_000);
    assert.equal(unchanged.anchorTimestamp, reEnabledAt);
  });

  it('keeps appearance mode independent from automatic rotation and never resets rotation cadence', () => {
    const anchor = 1_700_000_000_000;
    const storage = createMemoryStorage();
    let prefs = loadThemePreferences(storage, anchor);

    // Move to minute 5 (Black & Champagne Gold), then toggle appearance modes
    const atMinute5 = anchor + 5 * 60_000;
    assert.equal(computeActivePalette(prefs.themeSelection, prefs.anchorTimestamp, atMinute5), 'black-champagne-gold');

    prefs = nextThemePreferencesOnAppearanceChange(prefs, 'dark');
    assert.equal(prefs.anchorTimestamp, anchor);
    assert.equal(prefs.themeSelection, 'auto');
    assert.equal(resolveAppearanceMode(prefs.appearanceMode, false), 'dark');
    assert.equal(computeActivePalette(prefs.themeSelection, prefs.anchorTimestamp, atMinute5), 'black-champagne-gold');

    prefs = nextThemePreferencesOnAppearanceChange(prefs, 'light');
    assert.equal(prefs.anchorTimestamp, anchor);
    assert.equal(resolveAppearanceMode(prefs.appearanceMode, true), 'light');
    assert.equal(computeActivePalette(prefs.themeSelection, prefs.anchorTimestamp, atMinute5), 'black-champagne-gold');

    prefs = nextThemePreferencesOnAppearanceChange(prefs, 'system');
    assert.equal(resolveAppearanceMode(prefs.appearanceMode, true), 'dark');
    assert.equal(resolveAppearanceMode(prefs.appearanceMode, false), 'light');

    // Survives simulated refresh / restart
    saveThemePreferences(prefs, storage);
    const reloaded = loadThemePreferences(storage, atMinute5);
    assert.deepEqual(reloaded, prefs);
  });

  it('handles missing, corrupted, invalid, future-dated, or blocked storage gracefully', () => {
    const now = 1_700_000_000_000;

    // Null / unavailable storage
    const noStoragePrefs = loadThemePreferences(null, now);
    assert.equal(noStoragePrefs.appearanceMode, 'system');
    assert.equal(noStoragePrefs.themeSelection, 'auto');
    assert.equal(saveThemePreferences(noStoragePrefs, null), false);

    // Throwing storage (privacy mode / quota exceeded)
    const throwingStorage: StorageLike = {
      getItem() {
        throw new Error('SecurityError');
      },
      setItem() {
        throw new Error('QuotaExceededError');
      },
    };
    const safePrefs = loadThemePreferences(throwingStorage, now);
    assert.equal(safePrefs.appearanceMode, 'system');
    assert.equal(safePrefs.themeSelection, 'auto');
    assert.equal(saveThemePreferences(safePrefs, throwingStorage), false);

    // Corrupted JSON
    const corruptStorage = createMemoryStorage({ [THEME_STORAGE_KEY]: '{not-valid-json' });
    const recovered = loadThemePreferences(corruptStorage, now);
    assert.equal(recovered.appearanceMode, 'system');
    assert.equal(recovered.themeSelection, 'auto');
    assert.equal(recovered.anchorTimestamp, now);

    // Invalid fields & future anchor timestamp
    const weirdStorage = createMemoryStorage({
      [THEME_STORAGE_KEY]: JSON.stringify({
        appearanceMode: 'sepia',
        themeSelection: 'neon-pink',
        anchorTimestamp: now + 999_999,
      }),
    });
    const sanitized = loadThemePreferences(weirdStorage, now);
    assert.equal(sanitized.appearanceMode, 'system');
    assert.equal(sanitized.themeSelection, 'auto');
    assert.equal(sanitized.anchorTimestamp, now);
  });
});

describe('VR-DTS: Semantic Tokens, Functional Permanence & WCAG 2.2 AA Contrast (All 8 Combinations)', () => {
  const modes: ResolvedAppearance[] = ['light', 'dark'];

  it('emits an identical semantic CSS custom property keyset across all 8 theme variants', () => {
    const baselineKeys = Object.keys(buildCssVariableMap('deep-teal-coral', 'light')).sort();
    assert.ok(baselineKeys.length >= 45);

    for (const paletteId of PALETTE_ROTATION_ORDER) {
      for (const mode of modes) {
        const keys = Object.keys(buildCssVariableMap(paletteId, mode)).sort();
        assert.deepEqual(keys, baselineKeys, `Variable keys mismatch for ${paletteId} (${mode})`);
      }
    }
  });

  it('keeps permanent functional status colours strictly invariant across all 4 rotating palettes', () => {
    for (const mode of modes) {
      const expected = FUNCTIONAL_TOKENS[mode];
      for (const paletteId of PALETTE_ROTATION_ORDER) {
        const vars = buildCssVariableMap(paletteId, mode);
        assert.equal(vars['--vr-success-fg'], expected.successFg);
        assert.equal(vars['--vr-warning-fg'], expected.warningFg);
        assert.equal(vars['--vr-error-fg'], expected.errorFg);
        assert.equal(vars['--vr-info-fg'], expected.infoFg);
      }
    }

    assert.equal(FUNCTIONAL_TOKENS.light.successFg, '#15803D');
    assert.equal(FUNCTIONAL_TOKENS.light.errorFg, '#DC2626');
    assert.equal(FUNCTIONAL_TOKENS.light.warningFg, '#B45309');
    assert.equal(FUNCTIONAL_TOKENS.light.infoFg, '#2563EB');

    assert.equal(FUNCTIONAL_TOKENS.dark.successFg, '#4ADE80');
    assert.equal(FUNCTIONAL_TOKENS.dark.errorFg, '#F87171');
    assert.equal(FUNCTIONAL_TOKENS.dark.warningFg, '#FBBF24');
    assert.equal(FUNCTIONAL_TOKENS.dark.infoFg, '#60A5FA');
  });

  it('meets WCAG 2.2 AA contrast targets (>= 4.5:1 text, >= 3.0:1 UI boundaries) across all 8 combinations', () => {
    for (const paletteId of PALETTE_ROTATION_ORDER) {
      for (const mode of modes) {
        const t = PALETTES[paletteId][mode];
        const f = FUNCTIONAL_TOKENS[mode];
        const label = `${paletteId} (${mode})`;

        // Primary text (>= 4.5:1)
        assert.ok(contrastRatio(t.textPrimary, t.pageBg) >= 4.5, `${label}: textPrimary on pageBg`);
        assert.ok(contrastRatio(t.textPrimary, t.surfacePrimary) >= 4.5, `${label}: textPrimary on surfacePrimary`);
        assert.ok(contrastRatio(t.textPrimary, t.surfaceSecondary) >= 4.5, `${label}: textPrimary on surfaceSecondary`);
        assert.ok(contrastRatio(t.textPrimary, t.surfaceElevated) >= 4.5, `${label}: textPrimary on surfaceElevated`);
        assert.ok(contrastRatio(t.textPrimary, t.accentSurface) >= 4.5, `${label}: textPrimary on accentSurface`);

        // Secondary & muted text (>= 4.5:1)
        assert.ok(contrastRatio(t.textSecondary, t.pageBg) >= 4.5, `${label}: textSecondary on pageBg`);
        assert.ok(contrastRatio(t.textSecondary, t.surfacePrimary) >= 4.5, `${label}: textSecondary on surfacePrimary`);
        assert.ok(contrastRatio(t.textSecondary, t.surfaceSecondary) >= 4.5, `${label}: textSecondary on surfaceSecondary`);
        assert.ok(contrastRatio(t.textMuted, t.pageBg) >= 4.5, `${label}: textMuted on pageBg`);
        assert.ok(contrastRatio(t.textMuted, t.surfacePrimary) >= 4.5, `${label}: textMuted on surfacePrimary`);
        assert.ok(contrastRatio(t.textMuted, t.surfaceSecondary) >= 4.5, `${label}: textMuted on surfaceSecondary`);

        // Accessible accent text & accent surface text (>= 4.5:1)
        assert.ok(contrastRatio(t.accessibleAccentText, t.pageBg) >= 4.5, `${label}: accessibleAccentText on pageBg`);
        assert.ok(contrastRatio(t.accessibleAccentText, t.surfacePrimary) >= 4.5, `${label}: accessibleAccentText on surfacePrimary`);
        assert.ok(contrastRatio(t.accessibleAccentText, t.surfaceSecondary) >= 4.5, `${label}: accessibleAccentText on surfaceSecondary`);
        assert.ok(contrastRatio(t.accentSurfaceText, t.accentSurface) >= 4.5, `${label}: accentSurfaceText on accentSurface`);

        // Primary CTA & Nav CTA text (>= 4.5:1)
        assert.ok(contrastRatio(t.btnPrimaryFg, t.btnPrimaryBg) >= 4.5, `${label}: btnPrimaryFg on btnPrimaryBg`);
        assert.ok(contrastRatio(t.btnPrimaryFg, t.btnPrimaryHover) >= 4.5, `${label}: btnPrimaryFg on btnPrimaryHover`);
        assert.ok(contrastRatio(t.btnPrimaryFg, t.btnPrimaryPressed) >= 4.5, `${label}: btnPrimaryFg on btnPrimaryPressed`);
        assert.ok(contrastRatio(t.navCtaFg, t.navCtaBg) >= 4.5, `${label}: navCtaFg on navCtaBg`);
        assert.ok(contrastRatio(t.navCtaFg, t.navCtaHover) >= 4.5, `${label}: navCtaFg on navCtaHover`);

        // Interactive control borders & focus indicators (>= 3.0:1)
        assert.ok(contrastRatio(t.inputBorder, t.pageBg) >= 3.0, `${label}: inputBorder on pageBg`);
        assert.ok(contrastRatio(t.inputBorder, t.surfacePrimary) >= 3.0, `${label}: inputBorder on surfacePrimary`);
        assert.ok(contrastRatio(t.inputBorder, t.surfaceSecondary) >= 3.0, `${label}: inputBorder on surfaceSecondary`);
        assert.ok(contrastRatio(t.focusRing, t.pageBg) >= 3.0, `${label}: focusRing on pageBg`);
        assert.ok(contrastRatio(t.focusRing, t.surfacePrimary) >= 3.0, `${label}: focusRing on surfacePrimary`);

        // Functional status foregrounds against status surfaces & theme surfaces (>= 4.5:1)
        assert.ok(contrastRatio(f.successFg, f.successBg) >= 4.5, `${label}: successFg on successBg`);
        assert.ok(contrastRatio(f.successFg, t.surfacePrimary) >= 4.5, `${label}: successFg on surfacePrimary`);
        assert.ok(contrastRatio(f.warningFg, f.warningBg) >= 4.5, `${label}: warningFg on warningBg`);
        assert.ok(contrastRatio(f.warningFg, t.surfacePrimary) >= 4.5, `${label}: warningFg on surfacePrimary`);
        assert.ok(contrastRatio(f.errorFg, f.errorBg) >= 4.5, `${label}: errorFg on errorBg`);
        assert.ok(contrastRatio(f.errorFg, t.surfacePrimary) >= 4.5, `${label}: errorFg on surfacePrimary`);
        assert.ok(contrastRatio(f.infoFg, f.infoBg) >= 4.5, `${label}: infoFg on infoBg`);
        assert.ok(contrastRatio(f.infoFg, t.surfacePrimary) >= 4.5, `${label}: infoFg on surfacePrimary`);

        // Solid functional status buttons (>= 4.5:1 except large/icon-supported, verify exact target)
        assert.ok(contrastRatio(f.successSolidFg, f.successSolidBg) >= 4.5, `${label}: successSolidFg on successSolidBg`);
        assert.ok(contrastRatio(f.warningSolidFg, f.warningSolidBg) >= 4.5, `${label}: warningSolidFg on warningSolidBg`);
        assert.ok(contrastRatio(f.errorSolidFg, f.errorSolidBg) >= 4.5, `${label}: errorSolidFg on errorSolidBg`);
        assert.ok(contrastRatio(f.infoSolidFg, f.infoSolidBg) >= 4.5, `${label}: infoSolidFg on infoSolidBg`);
      }
    }
  });
});

describe('VR-DTS: Architecture Wiring, Motion Accessibility & Security Preservation', () => {
  const rootDir = path.resolve(import.meta.dirname, '..');

  it('bootstraps theme before first paint in index.html and mounts single ThemeProvider in src/main.tsx', () => {
    const indexHtml = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
    assert.ok(indexHtml.includes(THEME_STORAGE_KEY));
    assert.ok(indexHtml.includes('data-vr-palette') || indexHtml.includes('dataset.vrPalette'));
    assert.ok(indexHtml.includes('data-vr-mode') || indexHtml.includes('dataset.vrMode'));
    assert.ok(indexHtml.includes('240000'));
    assert.ok(indexHtml.includes('#12343B'), 'Fixed PWA theme-color should remain Deep Teal brand foundation');

    const mainTsx = fs.readFileSync(path.join(rootDir, 'src/main.tsx'), 'utf8');
    assert.ok(mainTsx.includes('<ThemeProvider>'));
    assert.ok(mainTsx.includes('</ThemeProvider>'));
  });

  it('defines smooth colour-only transitions (350-500ms), static-color locks, and reduced-motion rules without transition-all', () => {
    const css = fs.readFileSync(path.join(rootDir, 'src/index.css'), 'utf8');
    assert.ok(!css.includes('transition-all'), 'Must not contain global transition-all rules');
    assert.ok(css.includes('.vr-color-transition'));
    assert.ok(css.includes('420ms'));
    assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'));
    assert.ok(css.includes('[data-vr-static-colors="true"]'));

    for (const paletteId of PALETTE_ROTATION_ORDER) {
      if (paletteId !== DEFAULT_PALETTE_ID) {
        assert.ok(css.includes(`[data-vr-palette="${paletteId}"][data-vr-mode="light"]`));
      }
      assert.ok(css.includes(`[data-vr-palette="${paletteId}"][data-vr-mode="dark"]`));
    }
  });

  it('uses a single centralized rotation controller with lifecycle cleanup and no popups or countdowns', () => {
    const providerSrc = fs.readFileSync(path.join(rootDir, 'src/theme/ThemeProvider.tsx'), 'utf8');
    assert.ok(providerSrc.includes("addEventListener('visibilitychange'"));
    assert.ok(providerSrc.includes("addEventListener('focus'"));
    assert.ok(providerSrc.includes("addEventListener('pageshow'"));
    assert.ok(providerSrc.includes("addEventListener('online'"));
    assert.ok(providerSrc.includes('clearTimeout'));
    assert.ok(!providerSrc.includes('setInterval'), 'Must use single boundary setTimeout instead of polling interval');
    assert.ok(!providerSrc.includes('fetch('), 'Must not trigger network calls');
  });

  it('locks QR code presentation and gate scanner outcome surfaces from rotating brand colours', () => {
    const walletSrc = fs.readFileSync(path.join(rootDir, 'src/components/TicketsWallet.tsx'), 'utf8');
    assert.ok(walletSrc.includes("dark: '#000000', light: '#FFFFFF'"));
    assert.ok(walletSrc.includes('margin: 2'));
    assert.ok(walletSrc.includes('data-vr-static-colors="true"'));

    const gateSrc = fs.readFileSync(path.join(rootDir, 'src/components/GateScanner.tsx'), 'utf8');
    assert.ok(gateSrc.includes('data-vr-static-colors="true"'));

    const hostScanSrc = fs.readFileSync(path.join(rootDir, 'src/components/HostQrScanner.tsx'), 'utf8');
    assert.ok(hostScanSrc.includes('data-vr-static-colors="true"'));
  });

  it('keeps disabled payment, mock, demo seed, and bootstrap environment settings untouched', () => {
    const envExample = fs.readFileSync(path.join(rootDir, '.env.example'), 'utf8');
    assert.ok(envExample.includes('PAID_PAYMENTS_ENABLED="false"'));
    assert.ok(envExample.includes('ENABLE_DEMO_SEED="false"'));
    assert.ok(envExample.includes('ENABLE_MOCK_PAYMENT_SIMULATION="false"'));
    assert.ok(envExample.includes('ADMIN_BOOTSTRAP_ENABLED="false"'));
  });
});
