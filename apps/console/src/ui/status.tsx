import type { CSSProperties, ReactNode } from "react";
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

/** A bar on a time scale: its kind sets the ink, and only a failed one takes the status colour. */
export function StatusBar({ level, kind, className = "", style }: {
  level?: Attention; kind?: string; className?: string; style?: CSSProperties;
}) {
  return <i aria-hidden="true" className={("status-bar " + className).trim()} data-kind={kind} data-attention={level} style={style} />;
}
