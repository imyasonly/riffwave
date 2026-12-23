import type { ReactNode } from "react";

export interface EmptyStateProps {
  icon?: ReactNode;
  title: string;
  description?: string;
  actions?: ReactNode;
  className?: string;
}

export function EmptyState({
  icon,
  title,
  description,
  actions,
  className = "",
}: EmptyStateProps) {
  return (
    <div
      className={`flex flex-col items-center justify-center text-center px-6 py-10 space-y-3 ${className}`.trim()}
    >
      {icon && (
        <div
          className="w-11 h-11 rounded-[var(--radius-md)] border flex items-center justify-center text-[var(--accent-primary)]"
          style={{
            backgroundColor: "var(--bg-elevated)",
            borderColor: "var(--border-default)",
          }}
        >
          {icon}
        </div>
      )}
      <div className="space-y-1 max-w-[380px]">
        <h3 className="text-title font-semibold text-[var(--text-primary)] m-0">
          {title}
        </h3>
        {description && (
          <p className="text-footnote text-[var(--text-muted)] m-0 leading-relaxed">
            {description}
          </p>
        )}
      </div>
      {actions && <div className="flex items-center justify-center gap-2 pt-1">{actions}</div>}
    </div>
  );
}
