import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  applyThemeToDocument,
  computeActivePalette,
  getDefaultStorage,
  getMsUntilNextRotation,
  loadThemePreferences,
  nextThemePreferencesOnAppearanceChange,
  nextThemePreferencesOnSelectionChange,
  resolveAppearanceMode,
  saveThemePreferences,
  type PersistedThemePreferences,
} from './engine.ts';
import {
  type AppearanceMode,
  type PaletteId,
  type ResolvedAppearance,
  type ThemeSelection,
} from './palettes.ts';

interface ThemeContextValue {
  appearanceMode: AppearanceMode;
  resolvedAppearance: ResolvedAppearance;
  themeSelection: ThemeSelection;
  activePalette: PaletteId;
  isAutoRotating: boolean;
  setAppearanceMode: (mode: AppearanceMode) => void;
  setThemeSelection: (selection: ThemeSelection) => void;
  toggleLightDark: () => void;
}

const ThemeContext = createContext<ThemeContextValue | null>(null);

function readSystemPrefersDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches;
  } catch {
    return false;
  }
}

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [prefs, setPrefs] = useState<PersistedThemePreferences>(() =>
    loadThemePreferences(getDefaultStorage(), Date.now())
  );
  const [systemPrefersDark, setSystemPrefersDark] = useState<boolean>(() =>
    readSystemPrefersDark()
  );
  const [activePalette, setActivePalette] = useState<PaletteId>(() =>
    computeActivePalette(prefs.themeSelection, prefs.anchorTimestamp, Date.now())
  );

  const prefsRef = useRef(prefs);
  prefsRef.current = prefs;

  const timerRef = useRef<number | null>(null);

  const resolvedAppearance = useMemo<ResolvedAppearance>(
    () => resolveAppearanceMode(prefs.appearanceMode, systemPrefersDark),
    [prefs.appearanceMode, systemPrefersDark]
  );

  // Reconcile active palette immediately against elapsed wall-clock time
  const reconcilePalette = useCallback(() => {
    const current = prefsRef.current;
    const now = Date.now();
    const computed = computeActivePalette(current.themeSelection, current.anchorTimestamp, now);
    setActivePalette((prev) => (prev === computed ? prev : computed));
  }, []);

  // Listen to OS/browser dark mode preference changes
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => {
      setSystemPrefersDark(e.matches);
    };
    setSystemPrefersDark(mql.matches);
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', onChange);
      return () => mql.removeEventListener('change', onChange);
    }
    // Legacy Safari fallback
    mql.addListener(onChange);
    return () => mql.removeListener(onChange);
  }, []);

  // Single centralized rotation controller & boundary timer
  useEffect(() => {
    const clearScheduledTimer = () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    const scheduleNextBoundary = () => {
      clearScheduledTimer();
      const current = prefsRef.current;
      reconcilePalette();
      if (current.themeSelection !== 'auto') {
        return;
      }
      const now = Date.now();
      // Add a tiny 25ms buffer past the 4-minute boundary so elapsed/240000 cleanly increments
      const delay = Math.max(25, getMsUntilNextRotation(current.anchorTimestamp, now) + 25);
      timerRef.current = window.setTimeout(() => {
        reconcilePalette();
        scheduleNextBoundary();
      }, delay);
    };

    scheduleNextBoundary();

    const handleResume = () => {
      if (document.visibilityState === 'hidden') return;
      scheduleNextBoundary();
    };

    document.addEventListener('visibilitychange', handleResume);
    window.addEventListener('focus', handleResume);
    window.addEventListener('pageshow', handleResume);
    window.addEventListener('online', handleResume);

    return () => {
      clearScheduledTimer();
      document.removeEventListener('visibilitychange', handleResume);
      window.removeEventListener('focus', handleResume);
      window.removeEventListener('pageshow', handleResume);
      window.removeEventListener('online', handleResume);
    };
  }, [prefs.themeSelection, prefs.anchorTimestamp, reconcilePalette]);

  // Apply semantic CSS custom properties & .dark class on root before paint
  useLayoutEffect(() => {
    if (typeof document === 'undefined') return;
    applyThemeToDocument(document.documentElement, activePalette, resolvedAppearance);
  }, [activePalette, resolvedAppearance]);

  const setAppearanceMode = useCallback((mode: AppearanceMode) => {
    setPrefs((prev) => {
      const next = nextThemePreferencesOnAppearanceChange(prev, mode);
      saveThemePreferences(next, getDefaultStorage());
      return next;
    });
  }, []);

  const setThemeSelection = useCallback((selection: ThemeSelection) => {
    const now = Date.now();
    setPrefs((prev) => {
      const next = nextThemePreferencesOnSelectionChange(prev, selection, now);
      saveThemePreferences(next, getDefaultStorage());
      const nextPalette = computeActivePalette(next.themeSelection, next.anchorTimestamp, now);
      setActivePalette(nextPalette);
      return next;
    });
  }, []);

  const toggleLightDark = useCallback(() => {
    setAppearanceMode(resolvedAppearance === 'dark' ? 'light' : 'dark');
  }, [resolvedAppearance, setAppearanceMode]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      appearanceMode: prefs.appearanceMode,
      resolvedAppearance,
      themeSelection: prefs.themeSelection,
      activePalette,
      isAutoRotating: prefs.themeSelection === 'auto',
      setAppearanceMode,
      setThemeSelection,
      toggleLightDark,
    }),
    [
      prefs.appearanceMode,
      prefs.themeSelection,
      resolvedAppearance,
      activePalette,
      setAppearanceMode,
      setThemeSelection,
      toggleLightDark,
    ]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
};

export function useTheme(): ThemeContextValue {
  const ctx = useContext(ThemeContext);
  if (!ctx) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return ctx;
}
