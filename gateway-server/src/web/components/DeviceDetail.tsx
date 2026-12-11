// 设备详情（PG-6b）：原位替换设备列表。顶部「‹ 全部设备」返回（Esc 同效，
// 弹窗打开时让位给弹窗），标题行带暂停/恢复、移除（行内二次确认）与
// mismatch 专属的红色说明条 + 信任新身份；四个技术元数据字段 + 「到其他
// 设备的连接」表——每一行都是一条固定的平实原因文案，点击整行切换到那台
// 设备的详情。数据全部来自拓扑快照（SSE 实时推送，不另发请求）。
//
// GC-9 增强：基础信息区新增设备备注 note 的行内编辑（0..120 字符，实时
// 字数计数与超长校验提示，支持取消还原），保存经 onEditNote 回调走既有
// PATCH /api/v1/networks/:id/members/:nodeId（App 接线；未传时只读展示）；
// 裸 Unicode 箭头（‹ ›）统一换成 Icons.tsx 的 1.5px 细线 ChevronIcon。
import { useEffect, useId, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';

import type { LocaleKey, TranslateFn } from '../i18n/locales';
import {
  derivePeerConnRow,
  displayName,
  filterJoinedMembers,
  formatBytes,
  highestPluginVersion,
  isMemberPluginOutdated,
  memberStatusView,
  missingPluginVersionLabel,
  relativeText,
  relativeTime,
} from '../format';
import { ChevronIcon, EditIcon } from './Icons';
import type {
  MemberAction,
  NatType,
  TopologyMemberRow,
  TopologySnapshot,
  UiLocalState,
} from '../store/console-store';

export interface DeviceDetailProps {
  t: TranslateFn;
  topology: TopologySnapshot;
  member: TopologyMemberRow;
  latestPluginVersion?: string | null;
  isAdmin?: boolean;
  ui: UiLocalState;
  onUi: (patch: Partial<UiLocalState>) => void;
  busy: boolean;
  onBack: () => void;
  /** 点击「到其他设备的连接」的某一行 → 切换到那台设备 */
  onSelectDevice: (nodeId: string) => void;
  onMemberAction: (nodeId: string, action: MemberAction) => void;
  onRenameMember?: (nodeId: string, name: string) => void;
  /** 编辑设备备注（PATCH /networks/:id/members/:nodeId 的 note 字段）；缺省时备注只读展示 */
  onEditNote?: (nodeId: string, note: string) => void;
  onEditSubdomain?: (nodeId: string, pwaSubdomain: string | null) => Promise<LocaleKey | null>;
  onCopyField?: (value: string, toastKey: LocaleKey) => void;
  onOpenAdminGateway?: () => void;
  onRemoveMember: (nodeId: string) => void;
}

/** 备注的字数上限（与后端 NOTE_TOO_LONG 校验同界） */
const NOTE_MAX_LENGTH = 120;

function natWord(natType: NatType, t: TranslateFn): string {
  switch (natType) {
    case 'cone':
      return t('nat.cone');
    case 'symmetric':
      return t('nat.symmetric');
    case 'public':
      return t('nat.public');
    case 'unknown':
      return t('nat.unknown');
  }
}

export function DeviceDetail(props: DeviceDetailProps) {
  const {
    t,
    topology,
    member,
    latestPluginVersion,
    isAdmin = false,
    ui,
    onUi,
    busy,
    onBack,
    onSelectDevice,
    onMemberAction,
    onRenameMember,
    onEditNote,
    onEditSubdomain,
    onCopyField,
    onOpenAdminGateway,
    onRemoveMember,
  } = props;
  const maxPluginVer = highestPluginVersion(topology.members, latestPluginVersion);
  const pluginOutdated = isMemberPluginOutdated(member.pluginVersion, maxPluginVer);
  const [editingName, setEditingName] = useState(false);
  const [draftName, setDraftName] = useState(member.name ?? '');
  const [editingNote, setEditingNote] = useState(false);
  const [draftNote, setDraftNote] = useState(member.note ?? '');
  const [editingSubdomain, setEditingSubdomain] = useState(false);
  const [draftSubdomain, setDraftSubdomain] = useState(member.pwaSubdomain ?? '');
  const [subdomainErrorKey, setSubdomainErrorKey] = useState<LocaleKey | null>(null);
  const [subdomainBusy, setSubdomainBusy] = useState(false);
  const subdomainErrorId = useId();

  useEffect(() => {
    setEditingName(false);
    setDraftName(member.name ?? '');
    setEditingNote(false);
    setDraftNote(member.note ?? '');
    setEditingSubdomain(false);
    setDraftSubdomain(member.pwaSubdomain ?? '');
    setSubdomainErrorKey(null);
  }, [member.nodeId, member.name, member.note, member.pwaSubdomain]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || ui.dialog !== null || editingName || editingNote || editingSubdomain) return;
      event.preventDefault();
      onBack();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onBack, ui.dialog, editingName, editingNote, editingSubdomain]);

  const commitRename = (): void => {
    const trimmed = draftName.trim();
    setEditingName(false);
    if (trimmed.length >= 1 && trimmed.length <= 64 && trimmed !== (member.name ?? '')) {
      onRenameMember?.(member.nodeId, trimmed);
    } else {
      setDraftName(member.name ?? '');
    }
  };

  const commitNote = (): void => {
    setEditingNote(false);
    if (draftNote.length <= NOTE_MAX_LENGTH && draftNote !== (member.note ?? '')) {
      onEditNote?.(member.nodeId, draftNote);
    } else {
      setDraftNote(member.note ?? '');
    }
  };

  const cancelNote = (): void => {
    setEditingNote(false);
    setDraftNote(member.note ?? '');
  };

  const submitSubdomain = async (nextValue: string | null): Promise<void> => {
    if (onEditSubdomain === undefined || subdomainBusy) return;
    setSubdomainBusy(true);
    setSubdomainErrorKey(null);
    try {
      const errKey = await onEditSubdomain(member.nodeId, nextValue);
      if (errKey === null) {
        setEditingSubdomain(false);
        setDraftSubdomain(nextValue ?? '');
      } else {
        setSubdomainErrorKey(errKey);
      }
    } finally {
      setSubdomainBusy(false);
    }
  };

  const pwaTunnel = topology.pwaTunnel;
  const pwaNotReadyKey = ((): LocaleKey => {
    switch (pwaTunnel?.reason) {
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
  })();

  const status = memberStatusView(member.status, member.online, t);
  const confirmTarget = `remove-member:${member.nodeId}`;
  const confirmingRemove = ui.confirmTarget === confirmTarget;
  const noteTooLong = draftNote.length > NOTE_MAX_LENGTH;
  const noteErrorId = useId();
  const rows = filterJoinedMembers(topology.members)
    .filter((m) => m.nodeId !== member.nodeId)
    .map((other) => ({ other, ...derivePeerConnRow(t, member, other, topology.links) }));

  const toggleConfirmRemove = (): void => {
    if (confirmingRemove) {
      onUi({ confirmTarget: null });
      onRemoveMember(member.nodeId);
    } else {
      onUi({ confirmTarget });
    }
  };

  const openByKey = (event: ReactKeyboardEvent<HTMLTableRowElement>, nodeId: string): void => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      onSelectDevice(nodeId);
    }
  };

  return (
    <section className="device-detail">
      <button type="button" className="back-link" onClick={onBack}>
        <ChevronIcon direction="left" size={12} /> {t('devices.back')}
      </button>

      <div className="detail-head">
        {/* Dot Rule：圆点旁必须带状态词 */}
        <div className="detail-title">
          {editingName ? (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: '8px' }}>
              <input
                className="input"
                type="text"
                maxLength={64}
                autoFocus
                aria-label={t('devices.rename')}
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    commitRename();
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    setEditingName(false);
                    setDraftName(member.name ?? '');
                  }
                }}
              />
              <button type="button" className="btn primary" disabled={busy || draftName.trim() === ''} onClick={commitRename}>
                {t('common.save')}
              </button>
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => {
                  setEditingName(false);
                  setDraftName(member.name ?? '');
                }}
              >
                {t('common.cancel')}
              </button>
            </div>
          ) : (
            <h2 className="detail-name">{displayName(member, t)}</h2>
          )}
          <span className="status-inline">
            <span className="dot-row">
              <span className={`dot ${status.dot}`} aria-hidden="true" />
              {status.word}
            </span>
            {!member.online && member.lastSeenAt !== null && (
              <span className="status-last-seen">
                · {t('devices.lastSeen', { time: relativeText(t, relativeTime(member.lastSeenAt, Date.now())) })}
              </span>
            )}
          </span>
        </div>
        <div className="detail-actions">
          {onRenameMember !== undefined && !editingName && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => {
                setDraftName(member.name ?? displayName(member, t));
                setEditingName(true);
              }}
            >
              <EditIcon size={14} /> {t('devices.rename')}
            </button>
          )}
          {(member.status === 'authorized' || member.status === 'paused') && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => onMemberAction(member.nodeId, member.status === 'paused' ? 'resume' : 'pause')}
            >
              {member.status === 'paused' ? t('devices.resume') : t('devices.pause')}
            </button>
          )}
          <button
            type="button"
            data-confirm-trigger
            className={confirmingRemove ? 'btn danger solid' : 'btn danger'}
            disabled={busy}
            onClick={toggleConfirmRemove}
          >
            {confirmingRemove ? t('common.confirmRemove') : t('common.remove')}
          </button>
        </div>
      </div>

      {member.status === 'mismatch' && (
        <div className="detail-alert" role="alert">
          <p className="alert-text">{t('requests.identityChangedHint')}</p>
          <button type="button" className="btn primary" disabled={busy} onClick={() => onMemberAction(member.nodeId, 'repin')}>
            {t('requests.trustNewIdentity')}
          </button>
        </div>
      )}

      <dl className="meta-grid">
        <div className="meta-item">
          <dt>{t('devices.deviceId')}</dt>
          <dd className="mono">{member.nodeId}</dd>
        </div>
        <div className="meta-item">
          <dt>{t('devices.publicAddr')}</dt>
          <dd className="mono">{member.lastIp ?? '—'}</dd>
        </div>
        <div className="meta-item">
          <dt>{t('devices.networkType')}</dt>
          <dd>{natWord(member.natType, t)}</dd>
        </div>
        <div className="meta-item">
          <dt>{t('devices.totalRelay')}</dt>
          <dd className="mono">{formatBytes(member.cumulativeRelayBytes)}</dd>
        </div>
        <div className="meta-item">
          <dt>{t('devices.pluginVersion')}</dt>
          <dd className="device-version-detail">
            {member.pluginVersion ? (
              <span className="mono">v{member.pluginVersion}</span>
            ) : (
              <span className="muted">{missingPluginVersionLabel(member, t)}</span>
            )}
            {pluginOutdated && (
              <span className="badge badge-warn">{t('devices.pluginOutdatedBadge')}</span>
            )}
          </dd>
        </div>
        <div className="meta-item">
          <dt>{t('devices.note')}</dt>
          {editingNote ? (
            <dd>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <input
                  className="input"
                  type="text"
                  autoFocus
                  aria-label={t('devices.note')}
                  placeholder={t('devices.notePlaceholder')}
                  aria-invalid={noteTooLong}
                  aria-describedby={noteTooLong ? noteErrorId : undefined}
                  value={draftNote}
                  onChange={(e) => setDraftNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      if (!noteTooLong) commitNote();
                    } else if (e.key === 'Escape') {
                      e.preventDefault();
                      cancelNote();
                    }
                  }}
                />
                <span className="mono" style={{ flex: 'none', fontSize: 12, color: noteTooLong ? 'var(--danger)' : 'var(--ink-3)' }}>
                  {draftNote.length} / {NOTE_MAX_LENGTH}
                </span>
                <button type="button" className="btn primary" disabled={busy || noteTooLong} onClick={commitNote}>
                  {t('common.save')}
                </button>
                <button type="button" className="btn" disabled={busy} onClick={cancelNote}>
                  {t('common.cancel')}
                </button>
              </div>
              {noteTooLong && <p id={noteErrorId} className="form-error" role="alert">{t('error.noteTooLong')}</p>}
            </dd>
          ) : (
            <dd style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span className={member.note === null ? 'muted' : undefined}>{member.note ?? '—'}</span>
              {onEditNote !== undefined && (
                <button
                  type="button"
                  className="btn ghost"
                  disabled={busy}
                  onClick={() => {
                    setDraftNote(member.note ?? '');
                    setEditingNote(true);
                  }}
                >
                  <EditIcon size={14} /> {t('devices.editNote')}
                </button>
              )}
            </dd>
          )}
        </div>
        {member.status !== 'pending' && member.status !== 'revoked' && pwaTunnel !== undefined && (
          <div className="meta-item">
            <dt>{t('devices.pwaSectionLabel')}</dt>
            <dd>
              {pwaTunnel.status === 'ready' && member.pwaUrl ? (
                <div>
                  <div className="pwa-inline-row">
                    <code className="mono">{member.pwaUrl}</code>
                    <span className={member.pwaSubdomain ? 'badge ok' : 'badge muted'}>
                      {member.pwaSubdomain ? t('devices.pwaBadgeCustom') : t('devices.pwaBadgeAuto')}
                    </span>
                    <button
                      type="button"
                      className="btn ghost"
                      disabled={busy}
                      onClick={() => onCopyField?.(member.pwaUrl ?? '', 'devices.pwaUrlCopied')}
                    >
                      {t('devices.pwaCopyUrl')}
                    </button>
                    {(isAdmin || pwaTunnel.allowUserSubdomain) && onEditSubdomain !== undefined && !editingSubdomain && (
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
                </div>
              ) : (
                <div className="pwa-inline-row">
                  <span className="muted">{t(pwaNotReadyKey)}</span>
                  <a href={pwaTunnel.tutorialUrl} target="_blank" rel="noreferrer">
                    {t('devices.pwaGuideLink')}
                  </a>
                  {isAdmin && onOpenAdminGateway !== undefined && (
                    <button type="button" className="btn ghost" onClick={onOpenAdminGateway}>
                      {t('devices.pwaOpenAdminSettings')}
                    </button>
                  )}
                </div>
              )}
            </dd>
          </div>
        )}
      </dl>

      <h3 className="section-title">{t('devices.connectionsTitle')}</h3>
      {rows.length === 0 ? (
        <p className="empty-hint">{t('devices.emptyHint')}</p>
      ) : (
        <table className="device-table conn-table">
          <thead>
            <tr>
              <th scope="col">{t('network.devices')}</th>
              <th scope="col">{t('devices.path')}</th>
              <th scope="col">{t('devices.reason')}</th>
              <th scope="col" className="mono-col">
                {t('devices.latency')}
              </th>
              <th scope="col" aria-hidden="true" />
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const peerStatus = memberStatusView(row.other.status, row.other.online, t);
              return (
                <tr
                  key={row.other.nodeId}
                  className="device-row"
                  tabIndex={0}
                  aria-label={`${displayName(row.other, t)} (${peerStatus.word}) — ${row.kindWord}`}
                  onClick={() => onSelectDevice(row.other.nodeId)}
                  onKeyDown={(event) => openByKey(event, row.other.nodeId)}
                >
                  <td className="device-cell-name">
                    <div className="device-name-row">
                      <span className="device-name">{displayName(row.other, t)}</span>
                      <span className="dot-row peer-live-status">
                        <span className={`dot ${peerStatus.dot}`} aria-hidden="true" />
                        {peerStatus.word}
                      </span>
                    </div>
                    {row.other.note !== null && <div className="device-note">{row.other.note}</div>}
                  </td>
                  <td className="conn-kind-cell">
                    <div className="conn-kind">
                      <span className={`dot ${row.dot}`} aria-hidden="true" />
                      {row.kindWord}
                    </div>
                  </td>
                  <td className="conn-reason">{row.reason}</td>
                  <td className="device-cell-latency mono">{row.latency}</td>
                  <td className="row-arrow" aria-hidden="true">
                    <ChevronIcon direction="right" size={14} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
