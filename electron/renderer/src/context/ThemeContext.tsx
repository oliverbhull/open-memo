import React from 'react';
import { normalizeAccentColor, accentForeground, accentTextColor, DEFAULT_ACCENT_COLOR } from '../utils/colorUtils';

type ThemeContextValue = {
  primary: string;
  primaryText: string;
  setPrimary: (c: string) => void;
};

const ThemeContext = React.createContext<ThemeContextValue | undefined>(undefined);

function applyPrimary(color: string) {
  document.documentElement.style.setProperty('--primary', color);
  document.documentElement.style.setProperty('--primary-foreground', accentForeground(color));
  document.documentElement.style.setProperty('--primary-text', accentTextColor(color));
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [primary, setPrimaryState] = React.useState<string>(() => {
    const stored = localStorage.getItem('primary');
    return normalizeAccentColor(stored || DEFAULT_ACCENT_COLOR);
  });

  React.useEffect(() => {
    applyPrimary(primary);
    localStorage.setItem('primary', primary);
    void window.electronAPI.interface.setOverlayAccentColor(primary).catch(error => {
      console.warn('[Theme] Could not save the overlay accent color:', error);
    });
  }, [primary]);

  const value: ThemeContextValue = {
    primary,
    primaryText: accentTextColor(primary),
    setPrimary: (c) => setPrimaryState(normalizeAccentColor(c)),
  };

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  const ctx = React.useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme must be used within ThemeProvider');
  return ctx;
}
