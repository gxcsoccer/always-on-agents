import type { ComponentPropsWithRef } from "react";

export function IconButton({
  label,
  className = "",
  type = "button",
  ...button
}: ComponentPropsWithRef<"button"> & { label: string }) {
  return (
    <button
      type={type}
      className={"icon-button " + className}
      aria-label={label}
      title={label}
      {...button}
    />
  );
}
