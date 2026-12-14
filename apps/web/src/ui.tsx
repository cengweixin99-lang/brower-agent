export type IconName =
  | "arrow"
  | "article"
  | "browser"
  | "calendar"
  | "check"
  | "chevron"
  | "clip"
  | "clock"
  | "close"
  | "code"
  | "command"
  | "compare"
  | "down"
  | "download"
  | "expand"
  | "extract"
  | "file"
  | "form"
  | "globe"
  | "grid"
  | "help"
  | "history"
  | "left"
  | "lock"
  | "more"
  | "pause"
  | "plus"
  | "refresh"
  | "research"
  | "right"
  | "search"
  | "settings"
  | "shield"
  | "spark"
  | "square"
  | "terminal";

export function Icon({ name, className = "" }: { name: IconName; className?: string }) {
  return (
    <span className={`icon ${className}`} aria-hidden="true">
      <img src={`/icons/${name}.svg`} alt="" />
    </span>
  );
}

export function IconButton({
  name,
  label,
  onClick,
  disabled = false,
}: {
  name: IconName;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      className="icon-button"
      aria-label={label}
      title={label}
      onClick={onClick}
      disabled={disabled}
    >
      <Icon name={name} />
    </button>
  );
}
