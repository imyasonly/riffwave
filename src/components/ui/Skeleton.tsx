export function Skeleton({
  className = "",
  width,
  height,
}: {
  className?: string;
  width?: number | string;
  height?: number | string;
}) {
  return (
    <div
      aria-hidden="true"
      className={`rw-skeleton ${className}`.trim()}
      style={{ width, height }}
    />
  );
}
