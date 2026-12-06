import type { ReactNode } from "react";
import type { Attention } from "./controls";
import "./status.css";

export function StatusMark({ level }: { level?: Attention }) {
  return level ? <span aria-hidden="true" className="status-mark" data-attention={level} /> : null;
}

export function StatusWord({
  level,
  children,
  reply = false,
}: {
  level?: Attention;
  children: ReactNode;
  reply?: boolean;
}) {
  return (
    <span className="status-word" data-reply={reply || undefined} data-attention={level}>
      {!reply && <StatusMark level={level} />}
      {children}
    </span>
  );
}
