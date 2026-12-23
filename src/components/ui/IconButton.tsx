import type React from "react";

export interface IconButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  active?: boolean;
  "aria-label": string;
}

export function IconButton({
  active = false,
  className = "",
  type = "button",
  children,
  ...rest
}: IconButtonProps) {
  return (
    <button
      type={type}
      data-active={active ? "true" : undefined}
      className={`rw-icon-btn ${className}`.trim()}
      {...rest}
    >
      {children}
    </button>
  );
}
