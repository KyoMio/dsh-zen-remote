import { useEffect, useId, useRef, useState } from 'react';

import { copyTextToClipboard } from '../clipboard';
import { formatInviteExpiry } from '../format';
import { type Locale, type LocaleKey, type TranslateFn } from '../i18n/locales';
import { qrPngDataUrl } from '../qr-svg';
import {
  ConsoleApiError,
  type DevicePwaGrantResult,
  type TopologyMemberRow,
  type TopologyPwaTunnelSummary,
} from '../store/console-store';
import { EditIcon } from './Icons';

export interface PwaMobileCardProps {
  t: TranslateFn;
  locale?: Locale;
  networkId?: string;
  pwaTunnel: TopologyPwaTunnelSummary;
  member: TopologyMemberRow;
  isAdmin?: boolean;
  busy?: boolean;
  onCopyField?: (value: string, toastKey: LocaleKey) => Promise<boolean> | boolean | void;
  onEditSubdomain?: (nodeId: string, pwaSubdomain: string | null) => Promise<LocaleKey | null>;
  onMintGrant?: (nodeId: string, autoApprove: boolean) => Promise<DevicePwaGrantResult>;
  onOpenAdminGateway?: () => void;
}

/** Build an unambiguous identity key for the currently rendered device and PWA URL target. */
export function buildPwaCardTargetKey(target: {
  networkId?: string | null;
  nodeId: string;
  pwaUrl?: string | null;
  pwaSubdomain?: string | null;
}): string {
  return JSON.stringify([
    target.networkId ?? null,
    target.nodeId,
    target.pwaUrl ?? null,
    target.pwaSubdomain ?? null,
  ]);
}

function pwaNotReadyMessageKey(pwaTunnel: TopologyPwaTunnelSummary): LocaleKey {
  switch (pwaTunnel.reason) {
    case 'external_domain_required':
      return 'devices.pwaNotReadyExternal';
    case 'http_public_url':
      return 'devices.pwaNotReadyHttp';
    case 'cert_missing_wildcard':
      return 'devices.pwaNotReadyCertMissing';
    case 'cert_wildcard_mismatch':
      return 'devices.pwaNotReadyCertMismatch';
    case 'disabled':
    default:
      return 'devices.pwaNotReadyDisabled';
  }
}

export function PwaMobileCard(props: PwaMobileCardProps) {
  const {
    t,
    locale,
    networkId,
    pwaTunnel,
    member,
    isAdmin = false,
    busy = false,
    onCopyField,
    onEditSubdomain,
    onMintGrant,
    onOpenAdminGateway,
  } = props;

  const effectiveLocale = locale ?? 'zh';
  const activeTargetKey = buildPwaCardTargetKey({
    networkId,
    nodeId: member.nodeId,
    pwaUrl: member.pwaUrl,
    pwaSubdomain: member.pwaSubdomain,
  });
  const isMountedRef = useRef(true);
  const activeTargetKeyRef = useRef(activeTargetKey);
  activeTargetKeyRef.current = activeTargetKey;
  const grantReqSeqRef = useRef(0);
  const subdomainReqSeqRef = useRef(0);
  const copyReqSeqRef = useRef(0);
  const copiedTimerRef = useRef<number | null>(null);

  const [grant, setGrant] = useState<DevicePwaGrantResult | null>(null);
  const activeGrantKey = grant === null ? null : JSON.stringify([grant.grantId, grant.loginUrl]);
  const activeGrantKeyRef = useRef<string | null>(activeGrantKey);
  activeGrantKeyRef.current = activeGrantKey;
  const [autoApprove, setAutoApprove] = useState(true);
  const [busyGrant, setBusyGrant] = useState(false);
  const [grantErrorKey, setGrantErrorKey] = useState<LocaleKey | null>(null);
  const [copiedLogin, setCopiedLogin] = useState(false);

  const [editingSubdomain, setEditingSubdomain] = useState(false);
  const [draftSubdomain, setDraftSubdomain] = useState(member.pwaSubdomain ?? '');
  const [subdomainErrorKey, setSubdomainErrorKey] = useState<LocaleKey | null>(null);
  const [subdomainBusy, setSubdomainBusy] = useState(false);
  const subdomainErrorId = useId();

  const clearCopiedTimer = (): void => {
    if (copiedTimerRef.current !== null) {
      window.clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      grantReqSeqRef.current += 1;
      subdomainReqSeqRef.current += 1;
      copyReqSeqRef.current += 1;
      clearCopiedTimer();
    };
  }, []);

  useEffect(() => {
    grantReqSeqRef.current += 1;
    subdomainReqSeqRef.current += 1;
    copyReqSeqRef.current += 1;
    clearCopiedTimer();
    setBusyGrant(false);
    setSubdomainBusy(false);
    setGrant(null);
    setGrantErrorKey(null);
    setCopiedLogin(false);
    setEditingSubdomain(false);
    setDraftSubdomain(member.pwaSubdomain ?? '');
    setSubdomainErrorKey(null);
  }, [activeTargetKey, member.pwaSubdomain]);

  const submitSubdomain = async (nextSubdomain: string | null): Promise<void> => {
    if (onEditSubdomain === undefined || subdomainBusy) return;
    const targetNodeId = member.nodeId;
    const reqSeq = ++subdomainReqSeqRef.current;
    const reqTargetKey = activeTargetKeyRef.current;
    const isStale = (): boolean =>
      !isMountedRef.current || subdomainReqSeqRef.current !== reqSeq || activeTargetKeyRef.current !== reqTargetKey;

    setSubdomainBusy(true);
    setSubdomainErrorKey(null);
    try {
      const errKey = await onEditSubdomain(targetNodeId, nextSubdomain);
      if (isStale()) return;
      if (errKey !== null) {
        setSubdomainErrorKey(errKey);
        return;
      }
      copyReqSeqRef.current += 1;
      clearCopiedTimer();
      setCopiedLogin(false);
      setEditingSubdomain(false);
      setGrant(null);
    } finally {
      if (!isStale()) {
        setSubdomainBusy(false);
      }
    }
  };

  const handleGenerateQr = async (): Promise<void> => {
    if (onMintGrant === undefined || busyGrant || busy || !member.online) return;
    const targetNodeId = member.nodeId;
    const reqSeq = ++grantReqSeqRef.current;
    const reqTargetKey = activeTargetKeyRef.current;
    const isStale = (): boolean =>
      !isMountedRef.current || grantReqSeqRef.current !== reqSeq || activeTargetKeyRef.current !== reqTargetKey;

    copyReqSeqRef.current += 1;
    clearCopiedTimer();
    setBusyGrant(true);
    setGrantErrorKey(null);
    setCopiedLogin(false);
    try {
      const minted = await onMintGrant(targetNodeId, autoApprove);
      if (isStale()) return;
      copyReqSeqRef.current += 1;
      clearCopiedTimer();
      setCopiedLogin(false);
      setGrant(minted);
    } catch (err) {
      if (isStale()) return;
      if (err instanceof ConsoleApiError && err.code === 'PEER_OFFLINE') {
        setGrantErrorKey('devices.pwaDesktopOffline');
      } else {
        setGrantErrorKey('devices.pwaGrantError');
      }
    } finally {
      if (!isStale()) {
        setBusyGrant(false);
      }
    }
  };

  const scheduleCopiedReset = (): void => {
    clearCopiedTimer();
    copiedTimerRef.current = window.setTimeout(() => {
      copiedTimerRef.current = null;
      if (isMountedRef.current) {
        setCopiedLogin(false);
      }
    }, 1800);
  };

  const handleCopyLogin = async (url: string): Promise<void> => {
    const reqSeq = ++copyReqSeqRef.current;
    const reqTargetKey = activeTargetKeyRef.current;
    const reqGrantKey = activeGrantKeyRef.current;
    const isStale = (): boolean =>
      !isMountedRef.current ||
      copyReqSeqRef.current !== reqSeq ||
      activeTargetKeyRef.current !== reqTargetKey ||
      activeGrantKeyRef.current !== reqGrantKey;

    let copied = false;
    try {
      copied =
        onCopyField !== undefined
          ? (await onCopyField(url, 'devices.pwaLoginLinkCopied')) === true
          : await copyTextToClipboard(url);
    } catch {
      copied = false;
    }
    if (isStale()) return;
    if (copied) {
      setCopiedLogin(true);
      scheduleCopiedReset();
    } else {
      clearCopiedTimer();
      setCopiedLogin(false);
    }
  };

  const tunnelReady = pwaTunnel.status === 'ready' && typeof member.pwaUrl === 'string' && member.pwaUrl.length > 0;
  const qrImgUrl = grant !== null ? qrPngDataUrl(grant.loginUrl, { scale: 6, margin: 3 }) : null;
  const canEditSubdomain = (isAdmin || pwaTunnel.allowUserSubdomain) && onEditSubdomain !== undefined;

  return (
    <section className="pwa-mobile-card" aria-label={t('devices.pwaCardTitle')}>
      <div className="pwa-mobile-head">
        <div>
          <h2 className="section-title" style={{ margin: 0 }}>{t('devices.pwaCardTitle')}</h2>
          <p className="pwa-mobile-sub">{t('devices.pwaCardSubtitle')}</p>
        </div>
        {tunnelReady && onMintGrant !== undefined && (
          <button
            type="button"
            className="btn primary"
            disabled={busyGrant || busy || !member.online}
            onClick={() => void handleGenerateQr()}
          >
            {busyGrant
              ? t('devices.pwaGeneratingQr')
              : (grant !== null ? t('devices.pwaRegenerateQr') : t('devices.pwaGenerateQr'))}
          </button>
        )}
      </div>

      {grantErrorKey !== null && (
        <div className="pwa-notice-banner pwa-notice-banner--danger" role="alert">
          <p className="pwa-notice-text">{t(grantErrorKey)}</p>
        </div>
      )}

      {!tunnelReady ? (
        <div className="pwa-notice-banner" role="status">
          <p className="pwa-notice-text">{t(pwaNotReadyMessageKey(pwaTunnel))}</p>
          <div className="pwa-inline-row">
            <a href={pwaTunnel.tutorialUrl} target="_blank" rel="noopener noreferrer">
              {t('devices.pwaGuideLink')}
            </a>
            {isAdmin && onOpenAdminGateway !== undefined && (
              <button type="button" className="btn ghost" onClick={onOpenAdminGateway}>
                {t('devices.pwaOpenAdminSettings')}
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          {!member.online && (
            <div className="pwa-notice-banner" role="status">
              <p className="pwa-notice-text">{t('devices.pwaDesktopOffline')}</p>
            </div>
          )}

          <div className="pwa-mobile-body">
            <div className="pwa-mobile-meta">
              <div className="pwa-inline-row">
                <code className="mono">{member.pwaUrl}</code>
                <button
                  type="button"
                  className="btn ghost"
                  disabled={busy}
                  onClick={() => onCopyField?.(member.pwaUrl ?? '', 'devices.pwaUrlCopied')}
                >
                  {t('devices.pwaCopyUrl')}
                </button>
                {canEditSubdomain && !editingSubdomain && (
                  <button
                    type="button"
                    className="btn ghost"
                    disabled={busy}
                    onClick={() => {
                      setDraftSubdomain(member.pwaSubdomain ?? '');
                      setSubdomainErrorKey(null);
                      setEditingSubdomain(true);
                    }}
                  >
                    <EditIcon size={14} /> {t('devices.pwaEditSubdomain')}
                  </button>
                )}
              </div>

              {editingSubdomain && (
                <div className="pwa-subdomain-editor">
                  <div className="pwa-inline-row">
                    <input
                      className="input mono"
                      type="text"
                      autoFocus
                      aria-label={t('devices.pwaEditSubdomain')}
                      aria-invalid={subdomainErrorKey !== null}
                      aria-describedby={subdomainErrorKey !== null ? subdomainErrorId : undefined}
                      placeholder={t('devices.pwaSubdomainPlaceholder')}
                      value={draftSubdomain}
                      disabled={subdomainBusy}
                      onChange={(e) => {
                        setDraftSubdomain(e.target.value);
                        setSubdomainErrorKey(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void submitSubdomain(draftSubdomain.trim().toLowerCase() || null);
                        } else if (e.key === 'Escape') {
                          e.preventDefault();
                          setEditingSubdomain(false);
                          setDraftSubdomain(member.pwaSubdomain ?? '');
                          setSubdomainErrorKey(null);
                        }
                      }}
                    />
                    {pwaTunnel.baseDomain && (
                      <span className="mono muted">
                        .{pwaTunnel.baseDomain}
                        {pwaTunnel.publicPort !== null && pwaTunnel.publicPort !== 443 ? `:${pwaTunnel.publicPort}` : ''}
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn primary"
                      disabled={subdomainBusy || busy}
                      onClick={() => {
                        void submitSubdomain(draftSubdomain.trim().toLowerCase() || null);
                      }}
                    >
                      {t('common.save')}
                    </button>
                    {member.pwaSubdomain !== null && member.pwaSubdomain !== undefined && (
                      <button
                        type="button"
                        className="btn"
                        disabled={subdomainBusy || busy}
                        onClick={() => {
                          void submitSubdomain(null);
                        }}
                      >
                        {t('devices.pwaResetSubdomain')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="btn"
                      disabled={subdomainBusy}
                      onClick={() => {
                        setEditingSubdomain(false);
                        setDraftSubdomain(member.pwaSubdomain ?? '');
                        setSubdomainErrorKey(null);
                      }}
                    >
                      {t('common.cancel')}
                    </button>
                  </div>
                  <p className="field-hint">{t('devices.pwaSubdomainHint')}</p>
                  {subdomainErrorKey !== null && (
                    <p id={subdomainErrorId} className="form-error" role="alert">
                      {t(subdomainErrorKey)}
                    </p>
                  )}
                </div>
              )}

              {member.online && onMintGrant !== undefined && (
                <>
                  {grant === null && (
                    <p className="pwa-mobile-hint">{t('devices.pwaIdleHint')}</p>
                  )}

                  <label className="pwa-mobile-option">
                    <input
                      type="checkbox"
                      checked={autoApprove}
                      disabled={busyGrant || busy}
                      onChange={(e) => setAutoApprove(e.target.checked)}
                    />
                    <span>
                      {t('devices.pwaAutoApproveLabel')}
                      <span className="pwa-mobile-option-hint">{t('devices.pwaAutoApproveHint')}</span>
                    </span>
                  </label>

                  {grant !== null && (
                    <>
                      <div className="pwa-mobile-url-row">
                        <span className="mono pwa-mobile-url">{grant.loginUrl}</span>
                      </div>
                      <div className="pwa-mobile-actions">
                        <a className="btn primary" href={grant.loginUrl} target="_blank" rel="noopener noreferrer">
                          {t('devices.pwaOpenUrl')}
                        </a>
                        <button
                          type="button"
                          className="btn"
                          onClick={() => void handleCopyLogin(grant.loginUrl)}
                        >
                          {copiedLogin ? t('common.copied') : t('devices.pwaCopyLoginLink')}
                        </button>
                      </div>
                      <p className="pwa-mobile-expiry">
                        {t('devices.pwaGrantExpiresAt', { time: formatInviteExpiry(grant.expiresAt, effectiveLocale) })}
                      </p>
                      <p className="pwa-mobile-hint">
                        {grant.autoApprove ? t('devices.pwaGrantAutoHint') : t('devices.pwaGrantManualHint')}
                      </p>
                      {qrImgUrl === null && (
                        <p className="pwa-mobile-hint" role="status">
                          {t('devices.pwaQrTooLongHint')}
                        </p>
                      )}
                    </>
                  )}

                  <p className="pwa-mobile-hint">{t('devices.pwaFirstLoadHint')}</p>
                </>
              )}
            </div>

            {qrImgUrl !== null && grant !== null && (
              <div className="pwa-mobile-qr" aria-label={t('devices.pwaQrAlt')}>
                <img
                  className="pwa-mobile-qr-img"
                  src={qrImgUrl}
                  width={180}
                  height={180}
                  alt={t('devices.pwaQrAlt')}
                />
              </div>
            )}
          </div>
        </>
      )}
    </section>
  );
}
