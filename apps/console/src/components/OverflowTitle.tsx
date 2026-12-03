import { useEffect, useRef } from "react";

// Measure only on intent. Refreshing the list should never restart a title in motion.
export function OverflowTitle({ text }: { text: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const label = ref.current;
    const trigger = label?.closest("button,a");
    const content = label?.firstElementChild;
    if (!label || !trigger || !content) return;
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    let pan: Animation | undefined;
    const stop = () => {
      pan?.cancel();
      pan = undefined;
      label.removeAttribute("data-scrolling");
    };
    const start = (event: Event) => {
      if (event instanceof PointerEvent && event.pointerType === "touch") return;
      if (event.type === "focus" && !trigger.matches(":focus-visible")) return;
      if (reduced.matches || pan) return;
      const distance = label.scrollWidth - label.clientWidth;
      if (distance <= 1) return;
      const travel = (distance / 40) * 1000;
      const duration = 2 * travel + 1200;
      const end = "translateX(-" + distance + "px)";
      label.setAttribute("data-scrolling", "");
      pan = content.animate(
        [
          { transform: "translateX(0)", offset: 0 },
          { transform: "translateX(0)", offset: 600 / duration },
          { transform: end, offset: (600 + travel) / duration },
          { transform: end, offset: (1200 + travel) / duration },
          { transform: "translateX(0)", offset: 1 },
        ],
        duration,
      );
      pan.onfinish = stop;
    };
    trigger.addEventListener("pointerenter", start);
    trigger.addEventListener("focus", start);
    trigger.addEventListener("pointerleave", stop);
    trigger.addEventListener("blur", stop);
    reduced.addEventListener("change", stop);
    return () => {
      trigger.removeEventListener("pointerenter", start);
      trigger.removeEventListener("focus", start);
      trigger.removeEventListener("pointerleave", stop);
      trigger.removeEventListener("blur", stop);
      reduced.removeEventListener("change", stop);
      stop();
    };
  }, [text]);
  return (
    <span ref={ref} className="overflow-title" title={text}>
      <span>{text}</span>
    </span>
  );
}
