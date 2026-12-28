type NoticeIconKind = 'offline' | 'caution' | 'danger' | 'info' | 'positive' | 'reload' | 'spin'

interface NoticeIconProps {
  readonly kind: NoticeIconKind
  readonly className?: string | undefined
}

export function NoticeIcon({ kind, className }: NoticeIconProps) {
  const classes = [
    'zr-u-ico',
    kind === 'spin' ? 'zr-u-spin' : undefined,
    className,
  ].filter((part): part is string => part !== undefined && part !== '').join(' ')

  return (
    <svg
      className={classes}
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-notice-icon={kind}
    >
      {kind === 'offline' ? (
        <>
          <circle cx={8} cy={8} r={6} />
          <path d="M3.5 12.5 12.5 3.5" />
        </>
      ) : kind === 'danger' ? (
        <>
          <path d="M5.2 2h5.6L14 5.2v5.6L10.8 14H5.2L2 10.8V5.2L5.2 2Z" />
          <path d="M8 5.2v3.3M8 11h.01" />
        </>
      ) : kind === 'caution' ? (
        <>
          <path d="M7.1 2.4 1.6 12a1 1 0 0 0 .9 1.5h11a1 1 0 0 0 .9-1.5L8.9 2.4a1 1 0 0 0-1.8 0Z" />
          <path d="M8 6v2.8M8 11.2h.01" />
        </>
      ) : kind === 'positive' ? (
        <>
          <circle cx={8} cy={8} r={6} />
          <path d="m5.5 8.1 1.7 1.7 3.3-3.5" />
        </>
      ) : kind === 'reload' ? (
        <>
          <path d="M13.2 8a5.2 5.2 0 1 1-1.4-3.6" />
          <path d="M13.2 2.8v2.6h-2.6" />
        </>
      ) : kind === 'spin' ? (
        <path d="M14 8a6 6 0 1 1-1.7-4.2" />
      ) : (
        <>
          <circle cx={8} cy={8} r={6} />
          <path d="M8 7.3v3.5M8 5.2h.01" />
        </>
      )}
    </svg>
  )
}
