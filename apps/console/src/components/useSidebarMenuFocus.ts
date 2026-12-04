import { useEffect } from "react";

type FocusKey = Pick<KeyboardEvent, "key" | "altKey" | "ctrlKey" | "metaKey" | "isComposing">;

// Once a pointer has been used, only a key that navigates the UI should reveal its focus.
export function isSidebarNavigationKey(event: FocusKey, context: "trigger" | "menu" | "other") {
  if (event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return false;
  if (event.key === "Tab") return true;
  if (context === "trigger") return ["Enter", " ", "ArrowDown"].includes(event.key);
  if (context === "menu") {
    // Radix also moves focus by typing an item name in an open menu.
    return (
      event.key.length === 1 ||
      ["Enter", "Home", "End", "PageUp", "PageDown", "ArrowUp", "ArrowDown"].includes(event.key)
    );
  }
  return false;
}

// Radix moves focus on hover and restores it on close. Chromium can keep matching
// :focus-visible while the user switches from the keyboard to a pointer.
export function useSidebarMenuFocus() {
  useEffect(() => {
    const root = document.documentElement;
    const pointer = () => root.setAttribute("data-pointer-input", "");
    const keyboard = (event: KeyboardEvent) => {
      if (!root.hasAttribute("data-pointer-input")) return;
      const origin =
        event.target instanceof Element
          ? event.target.closest('.menu-trigger, [role="menu"]')
          : null;
      const context = origin?.matches('[role="menu"]') ? "menu" : origin ? "trigger" : "other";
      if (isSidebarNavigationKey(event, context)) root.removeAttribute("data-pointer-input");
    };
    const hoverItem = (event: PointerEvent) => {
      if (root.hasAttribute("data-pointer-input")) return;
      if (event.target instanceof Element && event.target.closest('.menu [role="menuitem"]'))
        pointer();
    };
    document.addEventListener("pointermove", hoverItem, true);
    document.addEventListener("pointerdown", pointer, true);
    document.addEventListener("keydown", keyboard, true);
    return () => {
      document.removeEventListener("pointermove", hoverItem, true);
      document.removeEventListener("pointerdown", pointer, true);
      document.removeEventListener("keydown", keyboard, true);
      root.removeAttribute("data-pointer-input");
    };
  }, []);
}
