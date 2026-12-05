import { expect, it } from "vitest";
import { isSidebarNavigationKey } from "../apps/console/src/components/useSidebarMenuFocus";

const plain = { altKey: false, ctrlKey: false, metaKey: false, isComposing: false };

it("keeps pointer-restored focus quiet on a closed sidebar menu trigger", () => {
  for (const key of ["Shift", "Control", "Meta", "g", "Escape", "ArrowUp"]) {
    expect(isSidebarNavigationKey({ ...plain, key }, "trigger")).toBe(false);
  }
  for (const key of ["Enter", " ", "ArrowDown"]) {
    expect(isSidebarNavigationKey({ ...plain, key }, "trigger")).toBe(true);
  }
});

it("recognizes tab navigation and navigation inside an open menu", () => {
  expect(isSidebarNavigationKey({ ...plain, key: "Tab" }, "other")).toBe(true);
  expect(isSidebarNavigationKey({ ...plain, key: "Escape" }, "menu")).toBe(false);
  for (const key of ["g", "Home", "End", "ArrowUp", "ArrowDown"]) {
    expect(isSidebarNavigationKey({ ...plain, key }, "menu")).toBe(true);
    expect(isSidebarNavigationKey({ ...plain, key }, "other")).toBe(false);
  }
});

it("ignores shortcuts, modifiers and IME composition", () => {
  for (const key of ["Tab", "Enter", "g"]) {
    for (const modifier of ["ctrlKey", "metaKey", "altKey", "isComposing"] as const) {
      expect(isSidebarNavigationKey({ ...plain, key, [modifier]: true }, "menu")).toBe(false);
    }
  }
});
