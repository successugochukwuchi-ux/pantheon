import React, { createContext, useContext, useEffect, useState } from 'react';

type Theme = 'light' | 'dark' | 'sepia' | 'ocean' | 'forest' | 'midnight' | 'sunset' | 'lavender' | 'velvet' | 'obsidian' | 'custom';

interface ThemeContextType {
  theme: Theme;
  setTheme: (theme: Theme) => void;
  customColors: Record<string, string>;
  setCustomColors: (colors: Record<string, string>) => void;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

export const ThemeProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [theme, setTheme] = useState<Theme>(() => {
    const saved = localStorage.getItem('colearn-theme');
    return (saved as Theme) || 'light';
  });

  const [customColors, setCustomColors] = useState<Record<string, string>>(() => {
    const defaults = {
      primary: '#000000',
      background: '#ffffff',
      foreground: '#000000',
      accent: '#f1f5f9'
    };
    try {
      const saved = localStorage.getItem('colearn-custom-colors');
      if (!saved) return defaults;
      const parsed = JSON.parse(saved);
      return parsed && typeof parsed === 'object' ? parsed : defaults;
    } catch {
      return defaults;
    }
  });

  useEffect(() => {
    localStorage.setItem('colearn-theme', theme);
    localStorage.setItem('colearn-custom-colors', JSON.stringify(customColors));
    
    const root = window.document.documentElement;
    root.classList.remove('light', 'dark', 'sepia', 'ocean', 'forest', 'midnight', 'sunset', 'lavender', 'velvet', 'obsidian', 'custom');
    root.classList.add(theme);
    
    // Handle shadcn dark mode class
    if (theme === 'dark' || theme === 'midnight' || theme === 'obsidian' || theme === 'velvet') {
      root.classList.add('dark');
    } else {
      root.classList.remove('dark');
    }

    // Apply custom colors if theme is 'custom'
    if (theme === 'custom') {
      Object.entries(customColors).forEach(([key, value]) => {
        const valStr = String(value);
        root.style.setProperty(`--${key}`, valStr);
        // Also apply to sidebar variables for custom theme
        if (key === 'background') root.style.setProperty('--sidebar', valStr);
        if (key === 'foreground') root.style.setProperty('--sidebar-foreground', valStr);
        if (key === 'primary') root.style.setProperty('--sidebar-primary', valStr);
        if (key === 'accent') root.style.setProperty('--sidebar-accent', valStr);
      });
    } else {
      // Clear inline styles when switching away from custom
      root.style.removeProperty('--primary');
      root.style.removeProperty('--background');
      root.style.removeProperty('--foreground');
      root.style.removeProperty('--accent');
      root.style.removeProperty('--sidebar');
      root.style.removeProperty('--sidebar-foreground');
      root.style.removeProperty('--sidebar-primary');
      root.style.removeProperty('--sidebar-accent');
    }
  }, [theme, customColors]);

  return (
    <ThemeContext.Provider value={{ theme, setTheme, customColors, setCustomColors }}>
      {children}
    </ThemeContext.Provider>
  );
};

export const useTheme = () => {
  const context = useContext(ThemeContext);
  if (context === undefined) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
};
