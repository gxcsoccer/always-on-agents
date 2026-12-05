import { createContext, useContext, type ReactNode } from "react";

type Theme = "light" | "dark";
const ThemeContext = createContext<Theme | undefined>(undefined);
export function Surface({ theme, children }: { theme?: Theme; children: ReactNode }) {
  return (
    <ThemeContext.Provider value={theme}>
      <div className="aoa" data-aoa-theme={theme}>
        {children}
      </div>
    </ThemeContext.Provider>
  );
}
// Portaled controls need the same scoped tokens as their trigger.
export function OverlaySurface({ children }: { children: ReactNode }) {
  const theme = useContext(ThemeContext);
  return (
    <div className="aoa" data-aoa-theme={theme}>
      {children}
    </div>
  );
}
