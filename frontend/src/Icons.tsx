import React from 'react';

export type IconProps = {
  size?: number;
  className?: string;
};

function Svg({
  size = 18,
  className,
  children,
}: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.85}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      {children}
    </svg>
  );
}

export function OverviewIcon({ size = 18, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <rect x="3" y="3" width="7.5" height="7.5" rx="2" />
      <rect x="13.5" y="3" width="7.5" height="7.5" rx="2" />
      <rect x="3" y="13.5" width="7.5" height="7.5" rx="2" />
      <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="2" />
    </Svg>
  );
}

export function BudgetIcon({ size = 18, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M4.5 16.5a8 8 0 1 1 15 0" />
      <path d="M12 13l3.5-3.5" />
      <circle cx="12" cy="13.5" r="1.5" />
      <path d="M5 19.5h14" />
    </Svg>
  );
}

export function TransactionsIcon({ size = 18, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M4 6h16" />
      <path d="M4 12h16" />
      <path d="M4 18h10" />
      <path d="M18 16l2 2-2 2" />
    </Svg>
  );
}

export function InsightsIcon({ size = 18, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M4 19.5h16" />
      <path d="M7 16v-5" />
      <path d="M12 16V8" />
      <path d="M17 16v-8.5" />
    </Svg>
  );
}

export function RulesIcon({ size = 18, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M4 7h10" />
      <circle cx="17" cy="7" r="2.25" />
      <path d="M10 17h10" />
      <circle cx="7" cy="17" r="2.25" />
    </Svg>
  );
}

export function AccountsIcon({ size = 18, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <rect x="2.75" y="5" width="18.5" height="14" rx="2.5" />
      <path d="M2.75 10h18.5" />
      <path d="M6.75 15h4" />
    </Svg>
  );
}

export function PlusIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M12 5v14" />
      <path d="M5 12h14" />
    </Svg>
  );
}

export function SearchIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <circle cx="11" cy="11" r="6.75" />
      <path d="M20 20l-4.2-4.2" />
    </Svg>
  );
}

export function SyncIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M20 5v5h-5" />
      <path d="M4 19v-5h5" />
      <path d="M19.2 10A7.5 7.5 0 0 0 6.3 6.8L4 9" />
      <path d="M4.8 14a7.5 7.5 0 0 0 12.9 3.2L20 15" />
    </Svg>
  );
}

export function CloseIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M6 6l12 12" />
      <path d="M18 6L6 18" />
    </Svg>
  );
}

export function ChevronLeftIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M15 18l-6-6 6-6" />
    </Svg>
  );
}

export function ChevronRightIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M9 18l6-6-6-6" />
    </Svg>
  );
}

export function SparklesIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M12 3l1.75 4.75L18.5 9.5l-4.75 1.75L12 16l-1.75-4.75L5.5 9.5l4.75-1.75L12 3z" />
      <path d="M19 15l.75 2L21.75 17.75 19.75 18.5 19 20.5l-.75-2-2-.75 2-.75.75-2z" />
    </Svg>
  );
}

export function SlidersIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M4 21v-7" />
      <path d="M4 10V3" />
      <path d="M12 21v-9" />
      <path d="M12 8V3" />
      <path d="M20 21v-5" />
      <path d="M20 12V3" />
      <path d="M2 14h4" />
      <path d="M10 8h4" />
      <path d="M18 16h4" />
    </Svg>
  );
}

export function CheckIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </Svg>
  );
}

export function TrashIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M3.5 6h17" />
      <path d="M8.5 6V4.25A1.25 1.25 0 0 1 9.75 3h4.5a1.25 1.25 0 0 1 1.25 1.25V6" />
      <path d="M6 6l1 13.25A1.75 1.75 0 0 0 8.75 21h6.5A1.75 1.75 0 0 0 17 19.25L18 6" />
      <path d="M10 10.5v6" />
      <path d="M14 10.5v6" />
    </Svg>
  );
}

export function UploadIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <path d="M12 15V4" />
      <path d="M7.5 8.5L12 4l4.5 4.5" />
      <path d="M4 16.5v2A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5v-2" />
    </Svg>
  );
}

export function CalendarIcon({ size = 16, className }: IconProps = {}) {
  return (
    <Svg size={size} className={className}>
      <rect x="3" y="4.5" width="18" height="16.5" rx="2.5" />
      <path d="M3 9.5h18" />
      <path d="M8 2.75v3.5" />
      <path d="M16 2.75v3.5" />
    </Svg>
  );
}
