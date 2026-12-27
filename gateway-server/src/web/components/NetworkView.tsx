// 网络视图（PG-6b）：概览三格（网络 / 加入申请·身份异常 / 网关中转）+ 设备
// 列表 + 「网络设置」「新建网络」两个居中模态框。
// 第 2 格严格遵守 One Tint Rule：身份异常（--danger-tint）优先于加入申请
// （--warn-tint），无待办不带底色；同一屏只有这一格会带色。
// 设备列表整行可点（Enter/Space 同效）进入原位详情（DeviceDetail）。
// 弹窗开关存 ui 切片——SSE 只替换 topology 切片，打开中的弹窗、行内二次
// 确认与输入中的草稿不会被实时推送冲掉。
// GC-9 增强：新建网络弹窗直接可配设备上限（组上限预填与阻断）与入网方式，
// 弹窗副标题展示建网额度；概览格融入当前组限额指标与本月中转流量条（≥80%
// 高水位 / 超限警示，控制连接不受影响）；网络设置弹窗展示组上限/单设备限速，
// 祖父超额存量（历史上限 > 组上限）可维持或缩容、不可上调；分项复制新增
// 第 4 项「无头命令」（界面掩码、复制完整命令，不破坏 joinKey 隐藏约定）；
// 设备列表补最后在线相对时间与实时中转速率。配额视图（quota）是可选 prop：
// App 未接线（或未拉到 /auth/me）时这些增强段整体不渲染，纯名称创建路径
// 与旧行为完全一致。
// GC-10b 对齐：locale 成为正式 prop（formatBytesQuota 的调用面契约，未传时
// 回落 readUiLocale()），祖父存量提示词条上移 locales.ts 双语词典；新建网络
// 弹窗只在组上限真的有限（非管理员）时展示组提示，管理员不再把系统硬上限
// 64 误标成「当前用户组最多 64 台」。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';

import { LOCALE_STORAGE_KEY, resolveLocale } from '../i18n/locales';
import { FormField } from './FormField';
import { FormError, StatusNotice } from './LiveRegion';
import type { Locale, LocaleKey, TranslateFn } from '../i18n/locales';
import {
  buildHeadlessJoinCommand,
  buildNetworkSettingsPatch,
  buildTopologyLinkIndex,
  computeUsagePercent,
  displayName,
  effectiveNetworkMaxPeers,
  filterJoinedMembers,
  formatBytesQuota,
  formatInviteExpiry,
  formatRate,
  highestPluginVersion,
  inviteExpiryDelay,
  isMemberPluginOutdated,
  isQuotaExceeded,
  maskInviteUri,
  memberStatusView,
  quotaUsageLevel,
  relativeText,
  relativeTime,
  resolveInviteLinkState,
  summarizeMemberConnections,
  summarizeNetworkPairs,
  validateNetworkSettingsDraft,
} from '../format';
import type { NetworkDirectRttError, NetworkMaxPeersError, NetworkNameError, UsageLevel } from '../format';
import { Modal } from './Modal';
import { ChevronIcon, LockIcon, RefreshIcon, SettingsIcon } from './Icons';
import { DeviceDetail } from './DeviceDetail';
import { handleTableRowPointerClick } from './AccessibleTable';
import type {
  AdmissionMode,
  DevicePwaGrantResult,
  MemberAction,
  NetworkView as NetworkSummary,
  TopologyLink,
  TopologyMemberRow,
  TopologySnapshot,
  UiLocalState,
  UserQuotaSummary,
} from '../store/console-store';

const EMPTY_MEMBERS: readonly TopologyMemberRow[] = [];
const EMPTY_LINKS: readonly TopologyLink[] = [];

export interface NetworkPatchInput {
  name?: string;
  admissionMode?: AdmissionMode;
  maxPeers?: number;
  peerDirectMaxRttMs?: number;
}

export interface NetworkViewProps {
  t: TranslateFn;
  /** 当前选中的网络（store.networks 里的那一条） */
  network: NetworkSummary;
  /** store.topology[network.id]，SSE 未首推前是 null */
  topology: TopologySnapshot | null;
  ui: UiLocalState;
  onUi: (patch: Partial<UiLocalState>) => void;
  /** 成员/网络动作在途（按钮统一禁用防双击） */
  busy: boolean;
  /** 复制完整邀请链接（App 负责剪贴板与 Toast） */
  onCopyInvite: () => void;
  /** 分项复制（网关地址 / 网络 ID / 入网口令 / 无头命令） */
  onCopyField?: (value: string, toastKey: LocaleKey) => Promise<boolean> | boolean | void;
  /** 当前登录用户的有效配额视图（GC-9 组限额指标与月度流量条）；缺省不渲染增强段 */
  quota?: UserQuotaSummary | null;
  /** formatBytesQuota 的语言实参（GC-10b 起 App 接线真实界面语言）；未传回落 readUiLocale() */
  locale?: Locale;
  /** 已知最新插件版本（来自管理员运行态或 Releases）；缺省仅按同网络节点最高版本号比对 */
  latestPluginVersion?: string | null;
  isAdmin?: boolean;
  onPatchNetwork: (patch: NetworkPatchInput) => Promise<LocaleKey | null | boolean>;
  onDeleteNetwork: () => Promise<LocaleKey | null | void>;
  onRotateInviteKey: () => Promise<LocaleKey | null | void>;
  onGenerateInvite?: () => Promise<LocaleKey | null | void>;
  onMemberAction: (nodeId: string, action: MemberAction) => void;
  onRenameMember?: (nodeId: string, name: string) => void;
  onEditNote?: (nodeId: string, note: string) => void;
  onEditSubdomain?: (nodeId: string, pwaSubdomain: string | null) => Promise<LocaleKey | null>;
  onMintPwaGrant?: (nodeId: string, autoApprove: boolean) => Promise<DevicePwaGrantResult>;
  onOpenAdminGateway?: () => void;
  onRemoveMember: (nodeId: string) => void;
}

/** GC-7b 契约：管理员不受组上限约束（maxNetworks 为 null），单网设备上限可满 64 台 */
function isQuotaUnlimited(quota: UserQuotaSummary | null): boolean {
  return quota !== null && quota.maxNetworks === null;
}

function readUiLocale(): Locale {
  try {
    return resolveLocale(localStorage.getItem(LOCALE_STORAGE_KEY), navigator.language);
  } catch {
    return 'zh';
  }
}

/**
 * 配额进度条的 4px 轨道（DESIGN.md Quota Meter；AccountSettingsModal 同款）。
 * 内联样式原因同上：CSP 下 style 属性是已豁免通道。
 */
function UsageMeter(props: { percent: number; level: UsageLevel; label: string }) {
  const fill = props.level === 'danger' ? 'var(--danger)' : props.level === 'warn' ? 'var(--warn)' : 'var(--accent)';
  return (
    <div role="img" aria-label={props.label} style={{ height: 4, borderRadius: 999, background: 'var(--surface-2)', overflow: 'hidden' }}>
      <div style={{ height: '100%', width: `${props.percent}%`, borderRadius: 999, background: fill }} />
    </div>
  );
}

/** 无头命令的展示掩码：与 maskInviteUri 同界——# 后的入网口令整体换圆点；复制按钮才给完整命令 */
function maskHeadlessCommand(command: string): string {
  const hashIndex = command.indexOf('#');
  if (hashIndex === -1) return command;
  return `${command.slice(0, hashIndex)}#••••••••"`;
}

function formatNameFieldError(error: NetworkNameError | null, t: TranslateFn): string | undefined {
  if (error === 'empty') return t('network.errorNameRequired');
  if (error === 'tooLong') return t('network.errorNameTooLong');
  return undefined;
}

function formatMaxPeersFieldError(error: NetworkMaxPeersError | null, max: number, t: TranslateFn): string | undefined {
  if (error === 'invalid' || error === 'belowMin') return t('network.errorMaxPeersRange', { max });
  if (error === 'aboveCap') return t('network.errorMaxPeersAboveCap', { max });
  return undefined;
}

function formatDirectRttFieldError(error: NetworkDirectRttError | null, t: TranslateFn): string | undefined {
  if (error === 'empty') return t('network.errorDirectRttRequired');
  if (error === 'invalid' || error === 'outOfRange') return t('network.errorDirectRttRange');
  return undefined;
}

interface SettingsModalProps {
  t: TranslateFn;
  network: NetworkSummary;
  busy: boolean;
  ui: UiLocalState;
  onUi: (patch: Partial<UiLocalState>) => void;
  /** 组上限 / 单设备限速展示与 maxPeers 校验边界（GC-9）；缺省维持旧 2..64 行为 */
  quota: UserQuotaSummary | null;
  onClose: () => void;
  onPatch: (patch: NetworkPatchInput) => Promise<LocaleKey | null | boolean>;
  onDelete: () => Promise<LocaleKey | null | void>;
  onRotate: () => Promise<LocaleKey | null | void>;
}

export function NetworkSettingsModal({ t, network, busy, ui, onUi, quota, onClose, onPatch, onDelete, onRotate }: SettingsModalProps) {
  const [baseline] = useState(() => ({ ...network }));
  const [name, setName] = useState(baseline.name);
  const [maxPeersDraft, setMaxPeersDraft] = useState(String(baseline.maxPeers));
  const [rttCapDraft, setRttCapDraft] = useState(String(baseline.peerDirectMaxRttMs));
  const [admissionMode, setAdmissionMode] = useState(baseline.admissionMode);
  const [saving, setSaving] = useState(false);
  const [actionErrorKey, setActionErrorKey] = useState<LocaleKey | null>(null);
  const [actionStatusKey, setActionStatusKey] = useState<LocaleKey | null>(null);
  const [statusSeq, setStatusSeq] = useState(0);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  // 危险按钮的两击确认统一走 ui.confirmTarget：同一时刻只有一个处于确认态，
  // 且点弹窗外任何位置都会被 App 的 document 级监听取消
  const confirmingRotate = ui.confirmTarget === 'rotate-key';
  const confirmingDelete = ui.confirmTarget === 'delete-network';

  // 组边界（GC-9）：普通用户封顶所在组上限；管理员（组上限不限）可到 64。
  // 祖父超额存量 = 当前上限高于组上限：可保持或缩容（对齐后端 PATCH 的
  // grandfatheredShrink 语义），不得上调超过组上限。
  const unlimitedPeers = isQuotaUnlimited(quota);
  const groupPeerCap = unlimitedPeers || quota === null ? 64 : quota.maxPeersPerNetwork;
  const grandfathered = quota !== null && !unlimitedPeers && network.maxPeers > groupPeerCap;
  const effectivePeerCap = Math.min(64, Math.max(groupPeerCap, network.maxPeers, baseline.maxPeers));

  const validation = validateNetworkSettingsDraft(name, maxPeersDraft, rttCapDraft, effectivePeerCap);
  const nameError = formatNameFieldError(validation.name, t);
  const maxPeersError = formatMaxPeersFieldError(validation.maxPeers, validation.maxPeersCap, t);
  const rttCapError = formatDirectRttFieldError(validation.peerDirectMaxRttMs, t);

  const patch = buildNetworkSettingsPatch(baseline, {
    name, maxPeers: maxPeersDraft, peerDirectMaxRttMs: rttCapDraft, admissionMode,
  }, effectivePeerCap);
  const close = (): void => {
    if (!busy && !inFlight.current) onClose();
  };
  const runAction = async (
    action: () => Promise<LocaleKey | null | boolean | void>,
    options?: { closeOnSuccess?: boolean; successStatusKey?: LocaleKey },
  ): Promise<void> => {
    if (busy || inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setActionErrorKey(null);
    try {
      const result = await action();
      if (!mounted.current) return;
      if (typeof result === 'string') {
        setActionStatusKey(null);
        setActionErrorKey(result);
      } else if (options?.closeOnSuccess && (result === true || result === null)) {
        onClose();
      } else if (options?.successStatusKey !== undefined && result !== false) {
        setActionStatusKey(options.successStatusKey);
        setStatusSeq((seq) => seq + 1);
      }
    } catch {
      if (mounted.current) {
        setActionStatusKey(null);
        setActionErrorKey('error.generic');
      }
    } finally {
      inFlight.current = false;
      if (mounted.current) setSaving(false);
    }
  };
  const save = (): void => {
    if (patch === null || busy || inFlight.current) return;
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    void runAction(() => onPatch(patch), { closeOnSuccess: true });
  };

  return (
    <Modal title={t('network.settingsTitle')} onClose={close}>
      <div className="modal-body">
        <FormField
          id="network-settings-name"
          label={t('network.name')}
          error={nameError}
          invalid={nameError !== undefined}
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              className="input"
              type="text"
              maxLength={32}
              value={name}
              disabled={busy || saving}
              onChange={(e) => {
                setActionErrorKey(null);
                setName(e.target.value);
              }}
            />
          )}
        </FormField>

        <FormField
          id="network-settings-max-peers"
          label={t('network.deviceLimit')}
          hints={[
            quota !== null && !unlimitedPeers ? t('network.groupPeerCap', { n: quota.maxPeersPerNetwork }) : null,
            unlimitedPeers ? t('account.adminQuotaNote') : null,
            grandfathered ? t('network.grandfatheredPeerCap') : null,
          ]}
          error={maxPeersError}
          invalid={maxPeersError !== undefined}
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              className="input input-narrow mono"
              type="number"
              min={2}
              max={effectivePeerCap}
              step={1}
              value={maxPeersDraft}
              disabled={busy || saving}
              onChange={(e) => {
                setActionErrorKey(null);
                setMaxPeersDraft(e.target.value);
              }}
            />
          )}
        </FormField>

        <FormField
          id="network-settings-rtt-cap"
          label={t('network.directRttCap')}
          hint={t('network.directRttCapHint')}
          error={rttCapError}
          invalid={rttCapError !== undefined}
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              className="input input-narrow mono"
              type="number"
              min={0}
              max={10000}
              step={1}
              value={rttCapDraft}
              disabled={busy || saving}
              onChange={(e) => {
                setActionErrorKey(null);
                setRttCapDraft(e.target.value);
              }}
            />
          )}
        </FormField>

        <fieldset className="field radio-group">
          <legend className="field-label">{t('network.admissionMode')}</legend>
          {(
            [
              ['both', t('network.admissionBoth')],
              ['manual', t('network.admissionManual')],
            ] as const
          ).map(([mode, label]) => (
            <label key={mode} className="radio-row">
              <input
                type="radio"
                name="admission-mode"
                checked={admissionMode === mode}
                disabled={busy || saving}
                onChange={() => {
                  setActionErrorKey(null);
                  setAdmissionMode(mode);
                }}
              />
              <span>{label}</span>
            </label>
          ))}
          {admissionMode === 'key' && <p className="field-hint">{t('network.admissionLegacyKeyHint')}</p>}
        </fieldset>

        <div className="danger-zone">
          <p className="danger-title">{t('network.dangerZone')}</p>
          {resolveInviteLinkState(network) === 'active' && (
            <div className="danger-row">
              <div>
                <span>{t('network.rotateInviteLink')}</span>
                <p className="danger-hint">{t('network.rotateHint')}</p>
              </div>
              <button
                type="button"
                data-confirm-trigger
                className={confirmingRotate ? 'btn danger solid' : 'btn danger'}
                disabled={busy || saving}
                onClick={() => {
                  if (busy || inFlight.current) return;
                  if (confirmingRotate) {
                    onUi({ confirmTarget: null });
                    void runAction(onRotate, { successStatusKey: 'toast.inviteReset' });
                  } else {
                    setActionErrorKey(null);
                    onUi({ confirmTarget: 'rotate-key' });
                  }
                }}
              >
                {confirmingRotate ? t('common.confirmReset') : t('common.reset')}
              </button>
            </div>
          )}
          <div className="danger-row">
            <div>
              <span>{t('network.deleteNetwork')}</span>
              <p className="danger-hint">{t('network.deleteHint')}</p>
            </div>
            <button
              type="button"
              data-confirm-trigger
              className={confirmingDelete ? 'btn danger solid' : 'btn danger'}
              disabled={busy || saving}
              onClick={() => {
                if (busy || inFlight.current) return;
                if (confirmingDelete) {
                  onUi({ confirmTarget: null });
                  void runAction(onDelete);
                } else {
                  setActionErrorKey(null);
                  onUi({ confirmTarget: 'delete-network' });
                }
              }}
            >
              {confirmingDelete ? t('common.confirmDelete') : t('common.delete')}
            </button>
          </div>
        </div>

        <StatusNotice className="form-status-ok" style={{ margin: 0 }} announceSeq={statusSeq}>
          {actionStatusKey !== null ? t(actionStatusKey) : null}
        </StatusNotice>

        <FormError>{actionErrorKey !== null ? t(actionErrorKey) : null}</FormError>

        <div className="modal-foot">
          <button type="button" className="btn" disabled={busy || saving} onClick={close}>
            {t('common.cancel')}
          </button>
          <button type="button" className="btn primary" disabled={busy || saving || patch === null} onClick={save}>
            {t('common.save')}
          </button>
        </div>
      </div>
    </Modal>
  );
}

/** 创建请求的扩展细节（GC-9）：旧调用面只取 name，两项按后端默认落库 */
export interface NewNetworkInput {
  maxPeers: number;
  admissionMode: AdmissionMode;
}

export interface NewNetworkModalProps {
  t: TranslateFn;
  ui: UiLocalState;
  onUi: (patch: Partial<UiLocalState>) => void;
  busy: boolean;
  /**
   * 创建网络。扩展形态（GC-9）第二参携带设备上限与入网方式；旧调用面
   * `(name) => void` 依然兼容（TypeScript 参数双变），未接线时上限与方式
   * 按后端默认落库（普通用户即所在组上限，管理员取系统默认上限）。
   */
  onCreate: (name: string, details?: NewNetworkInput) => Promise<LocaleKey | null | void> | void;
  /** 登录态有效配额视图：组上限预填、建网额度与超限阻断都依赖它；缺省退回纯名称创建 */
  quota?: UserQuotaSummary | null;
}

export function NewNetworkModal({ t, ui, onUi, busy, onCreate, quota }: NewNetworkModalProps) {
  const quotaView = quota ?? null;
  const unlimited = isQuotaUnlimited(quotaView);
  // 设备上限边界（GC-9）：普通用户封顶所在组上限并默认预填组上限，管理员可满 64 台
  const peerCeiling = unlimited || quotaView === null ? 64 : quotaView.maxPeersPerNetwork;
  const networkLimit = quotaView === null || unlimited ? null : quotaView.maxNetworks;
  const quotaReached = quotaView !== null && networkLimit !== null && quotaView.usedNetworks >= networkLimit;

  // 上限与方式的草稿放组件内 useState：弹窗打开期间 SSE 只替换 topology 切片、
  // 组件不卸载，输入不会被实时推送冲掉；每次打开重新挂载、按当次配额预填。
  const [maxPeersDraft, setMaxPeersDraft] = useState(() => String(peerCeiling >= 64 ? 8 : peerCeiling));
  const [admissionMode, setAdmissionMode] = useState<AdmissionMode>('both');
  const [nameTouched, setNameTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitErrorKey, setSubmitErrorKey] = useState<LocaleKey | null>(null);
  const inFlight = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const validation = validateNetworkSettingsDraft(ui.draftNetworkName, maxPeersDraft, '0', peerCeiling);
  const maxPeers = Number(maxPeersDraft);
  const showNameError = validation.name === 'tooLong' || (nameTouched && validation.name !== null);
  const nameError = showNameError ? formatNameFieldError(validation.name, t) : undefined;
  const maxPeersError = formatMaxPeersFieldError(validation.maxPeers, validation.maxPeersCap, t);
  const valid = validation.valid && !quotaReached;
  const close = (): void => {
    if (!busy && !inFlight.current) onUi({ dialog: null });
  };

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    setNameTouched(true);
    if (!valid || busy || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setSubmitErrorKey(null);
    try {
      const result = await onCreate(ui.draftNetworkName, { maxPeers, admissionMode });
      if (mounted.current && typeof result === 'string') {
        setSubmitErrorKey(result);
      }
    } catch {
      if (mounted.current) setSubmitErrorKey('error.generic');
    } finally {
      inFlight.current = false;
      if (mounted.current) setSubmitting(false);
    }
  };

  // 弹窗上方的建网额度（GC-9）：管理员上限标不限
  const quotaSubtitle =
    quotaView === null
      ? undefined
      : t('account.networkQuotaSummary', {
          used: quotaView.usedNetworks,
          limit: networkLimit === null ? t('common.unlimited') : networkLimit,
        });

  return (
    <Modal title={t('network.newNetworkTitle')} subtitle={quotaSubtitle} onClose={close}>
      <form
        className="modal-body"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <FormField
          id="new-network-name"
          label={t('network.name')}
          error={nameError}
          invalid={nameError !== undefined}
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              className="input"
              type="text"
              required
              maxLength={32}
              placeholder={t('network.namePlaceholder')}
              autoFocus
              value={ui.draftNetworkName}
              disabled={busy || submitting}
              onBlur={() => setNameTouched(true)}
              onChange={(e) => {
                setNameTouched(true);
                setSubmitErrorKey(null);
                onUi({ draftNetworkName: e.target.value });
              }}
            />
          )}
        </FormField>
        <FormField
          id="new-network-max-peers"
          label={t('network.deviceLimit')}
          hint={!unlimited && quotaView !== null ? t('network.groupPeerCap', { n: peerCeiling }) : undefined}
          error={maxPeersError}
          invalid={maxPeersError !== undefined}
        >
          {(fieldProps) => (
            <input
              {...fieldProps}
              className="input input-narrow mono"
              type="number"
              min={2}
              max={validation.maxPeersCap}
              step={1}
              value={maxPeersDraft}
              disabled={busy || submitting}
              onChange={(e) => {
                setSubmitErrorKey(null);
                setMaxPeersDraft(e.target.value);
              }}
            />
          )}
        </FormField>
        <fieldset className="field radio-group">
          <legend className="field-label">{t('network.admissionMode')}</legend>
          {(
            [
              ['both', t('network.admissionBoth')],
              ['manual', t('network.admissionManual')],
            ] as const
          ).map(([mode, label]) => (
            <label key={mode} className="radio-row">
              <input
                type="radio"
                name="new-network-admission"
                checked={admissionMode === mode}
                disabled={busy || submitting}
                onChange={() => {
                  setSubmitErrorKey(null);
                  setAdmissionMode(mode);
                }}
              />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        {quotaReached && (
          <>
            <p className="form-error">{t('account.quotaReached')}</p>
            <p className="field-hint">
              {t('network.groupNetworkCap', { n: networkLimit ?? 0 })}
              {quotaView.isExpiredFallback ? ` · ${t('account.groupExpired')}` : ''}
            </p>
          </>
        )}
        <FormError>{submitErrorKey !== null ? t(submitErrorKey) : null}</FormError>
        <div className="modal-foot">
          <button type="button" className="btn" disabled={busy || submitting} onClick={close}>
            {t('common.cancel')}
          </button>
          <button type="submit" className="btn primary" disabled={!valid || busy || submitting}>
            {t('common.create')}
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function NetworkView(props: NetworkViewProps) {
  const {
    t,
    network,
    topology,
    ui,
    onUi,
    busy,
    onCopyInvite,
    onCopyField,
    quota,
    locale,
    latestPluginVersion,
    onPatchNetwork,
    onDeleteNetwork,
    onRotateInviteKey,
    onGenerateInvite,
    onMemberAction,
    onRenameMember,
    onEditNote,
    onEditSubdomain,
    onMintPwaGrant,
    onOpenAdminGateway,
    onRemoveMember,
    isAdmin = false,
  } = props;
  // formatBytesQuota 的语言实参跟随真实界面语言（GC-10b：App 接线 locale prop），
  // 未传时回落本机读取——沿用 Modal.resolveCloseLabel 的同一 resolveLocale 先例
  const effectiveLocale = locale ?? readUiLocale();
  const [detailNodeId, setDetailNodeId] = useState<string | null>(null);
  const [inviteNow, setInviteNow] = useState(Date.now);
  const [generatingInvite, setGeneratingInvite] = useState(false);
  const generatingInviteRef = useRef(false);
  const mountedRef = useRef(true);
  const partsAnchorRef = useRef<HTMLDivElement | null>(null);
  const inviteState = resolveInviteLinkState(network, inviteNow);
  const inviteAvailable = inviteState !== 'inactive';
  const usesPassphrase = inviteState !== 'manual';
  const canCopyInvite = (): boolean => resolveInviteLinkState(network) !== 'inactive';

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleGenerateInvite = async (): Promise<void> => {
    if (busy || generatingInviteRef.current) return;
    generatingInviteRef.current = true;
    setGeneratingInvite(true);
    try {
      await (onGenerateInvite ?? onRotateInviteKey)();
    } finally {
      generatingInviteRef.current = false;
      if (mountedRef.current) setGeneratingInvite(false);
    }
  };

  useEffect(() => {
    if (inviteState !== 'active') return;
    let timer: number | undefined;
    const update = (): void => {
      const now = Date.now();
      setInviteNow(now);
      const delay = inviteExpiryDelay(network.inviteExpiresAt, now);
      if (delay > 0) timer = window.setTimeout(update, delay);
    };
    update();
    return () => window.clearTimeout(timer);
  }, [network.id, network.inviteExpiresAt, inviteState]);

  useEffect(() => {
    if (inviteAvailable) return;
    const details = partsAnchorRef.current?.querySelector('details');
    if (details) details.open = false;
  }, [inviteAvailable]);

  // 切换网络即退出详情并收起分项浮层：详情和链接都属于具体网络
  useEffect(() => {
    setDetailNodeId(null);
    generatingInviteRef.current = false;
    setGeneratingInvite(false);
    const details = partsAnchorRef.current?.querySelector('details');
    if (details) details.open = false;
  }, [network.id]);

  // 桌面浮层「分项复制」点击外部或按 Escape 收起
  useEffect(() => {
    const closeDetails = (restoreFocus: boolean): void => {
      const details = partsAnchorRef.current?.querySelector('details');
      if (!details || !details.open) return;
      details.open = false;
      if (restoreFocus) {
        details.querySelector<HTMLElement>('summary')?.focus();
      }
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target as Node | null;
      if (target && partsAnchorRef.current?.contains(target)) return;
      closeDetails(false);
    };
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === 'Escape') {
        closeDetails(true);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  const members = topology?.members ?? EMPTY_MEMBERS;
  const links = topology?.links ?? EMPTY_LINKS;
  const summary = topology?.summary ?? null;

  // 设备表只看占席位成员；pending 留在加入申请格，revoked 已移除
  const joinedMembers = useMemo(() => filterJoinedMembers(members), [members]);
  const linkIndex = useMemo(() => buildTopologyLinkIndex(links), [links]);
  const mismatched = members.filter((m) => m.status === 'mismatch');
  const pending = members.filter((m) => m.status === 'pending');
  // 组限额派生（GC-9）：quota 缺省（App 未接线）时全部增强段不渲染
  const quotaView = quota ?? null;
  // 席位计数 = 占席位数（authorized + paused + mismatch）/ 实际生效设备上限（网与组取较小值）；
  // 拓扑未首推时回落到网络列表里的 totalDevices / maxPeers
  const joinedCount = topology !== null ? joinedMembers.length : network.totalDevices;
  const maxPeers = effectiveNetworkMaxPeers(topology?.network.maxPeers ?? network.maxPeers, quotaView);
  const seatsFull = joinedCount >= maxPeers;
  const unlimitedPeers = isQuotaUnlimited(quotaView);
  const monthlyPercent = quotaView !== null ? computeUsagePercent(quotaView.usedMonthlyRelayBytes, quotaView.monthlyRelayQuotaBytes) : null;
  const monthlyLevel = quotaView !== null ? quotaUsageLevel(quotaView.usedMonthlyRelayBytes, quotaView.monthlyRelayQuotaBytes) : 'ok';
  const monthlyExceeded = quotaView !== null ? isQuotaExceeded(quotaView.usedMonthlyRelayBytes, quotaView.monthlyRelayQuotaBytes) : false;
  const headlessCommand = network.joinUri !== null ? buildHeadlessJoinCommand(network.joinUri) : '';

  // 连接对统计（cell 3）：严格按双向直连归并口径
  const pairSummary = useMemo(
    () => summarizeNetworkPairs(joinedMembers, links, linkIndex),
    [joinedMembers, links, linkIndex],
  );
  const memberRows = useMemo(
    () => joinedMembers.map((member) => ({
      member,
      connections: summarizeMemberConnections(member, joinedMembers, links, linkIndex),
    })),
    [joinedMembers, links, linkIndex],
  );
  const maxPluginVer = highestPluginVersion(joinedMembers, latestPluginVersion);

  const detailMember = detailNodeId !== null ? (members.find((m) => m.nodeId === detailNodeId) ?? null) : null;
  if (detailMember !== null && topology !== null) {
    return (
      <DeviceDetail
        t={t}
        topology={topology}
        member={detailMember}
        latestPluginVersion={maxPluginVer}
        ui={ui}
        onUi={onUi}
        busy={busy}
        onBack={() => {
          onUi({ confirmTarget: null });
          setDetailNodeId(null);
        }}
        onSelectDevice={(id) => {
          onUi({ confirmTarget: null });
          setDetailNodeId(id);
        }}
        onMemberAction={onMemberAction}
        onRenameMember={onRenameMember}
        onEditNote={onEditNote}
        onEditSubdomain={onEditSubdomain}
        onMintPwaGrant={onMintPwaGrant}
        onCopyField={onCopyField}
        onOpenAdminGateway={onOpenAdminGateway}
        onRemoveMember={onRemoveMember}
        isAdmin={isAdmin}
        locale={effectiveLocale}
      />
    );
  }

  return (
    <section className="network-view">
      <div className="overview-grid">
        {/* 第 1 格：网络 */}
        <section className="overview-cell cell-network">
          <div className="cell-head">
            <h1 className="network-name">{network.name}</h1>
            <button type="button" className="btn ghost" onClick={() => onUi({ dialog: 'network-settings' })}>
              <SettingsIcon size={14} /> {t('network.settings')}
            </button>
          </div>
          <p className={`device-count mono${seatsFull ? ' full' : ''}`}>
            {t('network.deviceCount', { count: joinedCount, max: maxPeers })}
            {seatsFull && <span className="count-full"> {t('network.capacityFull')}</span>}
          </p>
          <div className="invite-head">
            <span className="field-label">{t('network.inviteLink')}</span>
            {usesPassphrase && (
              <button
                type="button"
                className={inviteState === 'active' ? 'btn ghost invite-action-btn' : 'btn primary invite-action-btn'}
                disabled={busy || generatingInvite}
                onClick={() => void handleGenerateInvite()}
              >
                {inviteState === 'active' && <RefreshIcon size={13} />}
                {generatingInvite
                  ? t('network.generatingInviteLink')
                  : t(inviteState === 'active' ? 'network.regenerateInviteLink' : 'network.generateInviteLink')}
              </button>
            )}
          </div>
          {inviteState === 'active' && (
            <p className="invite-hint">
              {t('network.inviteExpiry', { time: formatInviteExpiry(network.inviteExpiresAt, effectiveLocale) })}
              {' · '}{t('network.inviteUses', { used: network.inviteUses, max: network.inviteMaxUses })}
            </p>
          )}
          <div className={`invite-box${inviteAvailable ? '' : ' is-empty'}`}>
            {inviteAvailable && network.joinUri !== null ? (
              <>
                <code className="invite-key mono">{maskInviteUri(network.joinUri)}</code>
                <button type="button" className="btn primary" onClick={() => { if (canCopyInvite()) onCopyInvite(); }}>
                  {t('common.copy')}
                </button>
              </>
            ) : (
              <>
                <span className="invite-placeholder">{t('network.inviteEmpty')}</span>
                <button type="button" className="btn" disabled>
                  {t('common.copy')}
                </button>
              </>
            )}
          </div>
          <p className="invite-hint">
            {t(
              inviteState === 'inactive'
                ? 'network.inviteEmptyHint'
                : inviteState === 'manual'
                  ? 'network.inviteHintManual'
                  : 'network.inviteHint',
            )}
          </p>
          <div ref={partsAnchorRef} className="invite-parts-anchor">
            {!inviteAvailable ? (
              <button type="button" className="invite-parts-summary is-disabled" disabled>
                {t('network.copyPartsSummary')}
              </button>
            ) : (
              <details className="invite-parts">
                <summary className="invite-parts-summary">{t('network.copyPartsSummary')}</summary>
                <div className="invite-parts-list">
                  <div className="invite-part-row">
                    <span className="invite-part-label">{t('network.partGatewayUrl')}</span>
                    <code className="invite-part-value mono" title={network.gatewayUrl || undefined}>
                      {network.gatewayUrl || '—'}
                    </code>
                    <button
                      type="button"
                      className="btn ghost"
                      aria-label={`${t('common.copy')} ${t('network.partGatewayUrl')}`}
                      disabled={!network.gatewayUrl}
                      onClick={() => onCopyField?.(network.gatewayUrl, 'toast.gatewayUrlCopied')}
                    >
                      {t('common.copy')}
                    </button>
                  </div>
                  <div className="invite-part-row">
                    <span className="invite-part-label">{t('network.partNetworkId')}</span>
                    <code className="invite-part-value mono" title={network.id}>
                      {network.id}
                    </code>
                    <button
                      type="button"
                      className="btn ghost"
                      aria-label={`${t('common.copy')} ${t('network.partNetworkId')}`}
                      onClick={() => onCopyField?.(network.id, 'toast.networkIdCopied')}
                    >
                      {t('common.copy')}
                    </button>
                  </div>
                  <div className="invite-part-row">
                    <span className="invite-part-label">{t('network.partJoinPassphrase')}</span>
                    {network.admissionMode === 'manual' ? (
                      <span className="invite-part-note">{t('network.partPassphraseManualNote')}</span>
                    ) : (
                      <>
                        <code className="invite-part-value mono">••••••••••••</code>
                        <button
                          type="button"
                          className="btn ghost"
                          aria-label={`${t('common.copy')} ${t('network.partJoinPassphrase')}`}
                          disabled={network.joinKey === null}
                          onClick={() => { if (canCopyInvite() && network.joinKey !== null) onCopyField?.(network.joinKey, 'toast.joinPassphraseCopied'); }}
                        >
                          {t('common.copy')}
                        </button>
                      </>
                    )}
                  </div>
                  {/* 第 4 项（GC-9）：一键加入命令行。界面只展示掩码（# 后口令
                      换圆点，与 maskInviteUri 同界），复制按钮交完整命令给 App 的
                      分项复制回调——不以明文破坏 joinKey 隐藏约定。 */}
                  <div className="invite-part-row">
                    <span className="invite-part-label">{t('network.partHeadlessCommand')}</span>
                    <code
                      className="invite-part-value mono"
                      title={maskHeadlessCommand(headlessCommand)}
                    >
                      {maskHeadlessCommand(headlessCommand)}
                    </code>
                    <button
                      type="button"
                      className="btn ghost"
                      aria-label={`${t('common.copy')} ${t('network.partHeadlessCommand')}`}
                      disabled={network.joinUri === null}
                      onClick={() => { if (canCopyInvite() && network.joinUri !== null) onCopyField?.(headlessCommand, 'toast.headlessCommandCopied'); }}
                    >
                      {t('common.copy')}
                    </button>
                    <span className="invite-part-note">{t('network.headlessCommandHint')}</span>
                  </div>
                </div>
              </details>
            )}
          </div>
        </section>

        {/* 第 2 格：身份异常优先，其次加入申请；都没有则空态（无底色） */}
        {mismatched.length > 0 ? (
          <section className="overview-cell cell-requests tint-danger">
            <p className="cell-label">
              <span className="dot danger" aria-hidden="true" /> {t('overview.actionNeeded')}
            </p>
            {mismatched.map((member) => {
              const target = `remove-member:${member.nodeId}`;
              const confirming = ui.confirmTarget === target;
              return (
                <div key={member.nodeId} className="request-block">
                  <p className="request-title">{t('requests.identityChanged', { name: displayName(member, t) })}</p>
                  <p className="request-hint">{t('requests.identityChangedHint')}</p>
                  <div className="request-actions">
                    <button
                      type="button"
                      data-confirm-trigger
                      className={confirming ? 'btn danger solid' : 'btn danger'}
                      onClick={() => {
                        if (confirming) {
                          onUi({ confirmTarget: null });
                          onRemoveMember(member.nodeId);
                        } else {
                          onUi({ confirmTarget: target });
                        }
                      }}
                    >
                      {confirming ? t('common.confirmRemove') : t('common.remove')}
                    </button>
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy}
                      onClick={() => {
                        onUi({ confirmTarget: null });
                        onMemberAction(member.nodeId, 'repin');
                      }}
                    >
                      {t('requests.trustNewIdentity')}
                    </button>
                  </div>
                </div>
              );
            })}
          </section>
        ) : pending.length > 0 ? (
          <section className="overview-cell cell-requests tint-warn">
            <p className="cell-label">
              <span className="dot warn" aria-hidden="true" /> {t('network.joinRequests')}
              <span className="badge mono">{pending.length}</span>
            </p>
            {pending.map((member) => (
              <div key={member.nodeId} className="request-block">
                <p className="request-title">{displayName(member, t)}</p>
                <p className="request-hint">
                  {t('identity.verified')} · {relativeText(t, relativeTime(member.lastSeenAt, Date.now()))}
                </p>
                {seatsFull && <p className="request-hint warn-text">{t('requests.fullHint')}</p>}
                <div className="request-actions">
                  <button
                    type="button"
                    className="btn"
                    disabled={busy}
                    onClick={() => {
                      onUi({ confirmTarget: null });
                      onMemberAction(member.nodeId, 'reject');
                    }}
                  >
                    {t('requests.reject')}
                  </button>
                  <button
                    type="button"
                    className="btn primary"
                    disabled={busy || seatsFull}
                    onClick={() => {
                      onUi({ confirmTarget: null });
                      onMemberAction(member.nodeId, 'approve');
                    }}
                  >
                    {t('requests.approve')}
                  </button>
                </div>
              </div>
            ))}
          </section>
        ) : (
          <section className="overview-cell cell-requests">
            <p className="cell-label">{t('network.joinRequests')}</p>
            <p className="empty-line">{t('overview.requestsEmpty')}</p>
            <p className="invite-hint">{t('overview.requestsEmptyHint')}</p>
          </section>
        )}

        {/* 第 3 格：网关中转 */}
        <section className="overview-cell cell-relay">
          <p className="cell-label">{t('overview.gatewayRelay')}</p>
          <p className="rate mono">{formatRate(summary?.totalLiveRelayKbps ?? 0)}</p>
          <p className="cell-sub">{t('overview.connections', { total: pairSummary.total, direct: pairSummary.direct })}</p>
          {/* 月度流量条（GC-9）：组设了月度上限才出进度条；管理员标不限 */}
          {quotaView !== null && (
            <div style={{ marginTop: 10 }}>
              <div className="field-label" style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <span>{t('overview.monthlyTraffic')}</span>
                <span className="mono">
                  {quotaView.monthlyRelayQuotaBytes === null
                    ? t('common.unlimited')
                    : t('common.usedOfLimit', {
                        // formatBytesQuota 的返回值刻意语言无关（GC-7b），
                        // locale 实参只是调用面契约
                        used: formatBytesQuota(quotaView.usedMonthlyRelayBytes, effectiveLocale),
                        limit: formatBytesQuota(quotaView.monthlyRelayQuotaBytes, effectiveLocale),
                      })}
                </span>
              </div>
              {monthlyPercent !== null && (
                <div style={{ marginTop: 6 }}>
                  <UsageMeter
                    percent={monthlyPercent}
                    level={monthlyLevel}
                    label={t('common.usedOfLimit', {
                      used: formatBytesQuota(quotaView.usedMonthlyRelayBytes, effectiveLocale),
                      limit: formatBytesQuota(quotaView.monthlyRelayQuotaBytes, effectiveLocale),
                    })}
                  />
                </div>
              )}
              {monthlyExceeded ? (
                <>
                  <p className="invite-hint" style={{ margin: '6px 0 0' }}>
                    {t('overview.monthlyTrafficExceeded')}
                  </p>
                  <p className="invite-hint" style={{ margin: '2px 0 0' }}>
                    {t('admin.quotaThrottleNote')}
                  </p>
                </>
              ) : monthlyLevel === 'warn' && monthlyPercent !== null ? (
                <p className="invite-hint" style={{ margin: '6px 0 0' }}>
                  {t('overview.monthlyTrafficNearLimit', { percent: monthlyPercent })}
                </p>
              ) : null}
            </div>
          )}
          <p className="e2ee-note">
            <LockIcon size={14} /> {t('overview.e2eeNote')}
          </p>
        </section>
      </div>

      <div className="device-section">
        <div className="devices-head">
          <h2 className="section-title">
            {t('network.devices')} <span className="muted-count">{joinedMembers.length}</span>
          </h2>
          <p className="section-hint">{t('devices.clickHint')}</p>
        </div>
        {joinedMembers.length === 0 ? (
          <div className="empty-devices">
            <h3>{t('devices.empty')}</h3>
            <p>{t('devices.emptyBody')}</p>
          </div>
        ) : (
          <table role="table" className="device-table">
            <thead role="rowgroup">
              <tr role="row">
                <th role="columnheader" scope="col">{t('network.devices')}</th>
                <th role="columnheader" scope="col">{t('devices.status')}</th>
                <th role="columnheader" scope="col">{t('devices.connections')}</th>
                <th role="columnheader" scope="col" className="mono-col">
                  {t('devices.latency')}
                </th>
                <th role="columnheader" scope="col" aria-hidden="true" />
              </tr>
            </thead>
            <tbody
              role="rowgroup"
              onClick={(event) =>
                handleTableRowPointerClick(event, (nodeId) => {
                  onUi({ confirmTarget: null });
                  setDetailNodeId(nodeId);
                })
              }
            >
              {memberRows.map(({ member, connections }) => {
                const status = memberStatusView(member.status, member.online, t);
                const { direct, relay, blocked, latency } = connections;
                const showConn = member.status === 'authorized' && member.online && (direct + relay + blocked > 0);
                // 离线设备补最后在线相对时间（GC-9）
                const lastSeenText = member.online ? null : relativeText(t, relativeTime(member.lastSeenAt, Date.now()));
                return (
                  <tr
                    role="row"
                    key={member.nodeId}
                    data-device-id={member.nodeId}
                    className={`device-row${member.status === 'paused' ? ' is-paused' : ''}`}
                  >
                    <td role="cell" className="device-cell-name" data-label={t('network.devices')}>
                      <button
                        type="button"
                        className="row-trigger-btn"
                        onClick={() => {
                          onUi({ confirmTarget: null });
                          setDetailNodeId(member.nodeId);
                        }}
                      >
                        <span className="device-name-line">
                          <span className="device-name">{displayName(member, t)}</span>
                          {member.pluginVersion && (
                            <span className="device-version mono">v{member.pluginVersion}</span>
                          )}
                          {isMemberPluginOutdated(member.pluginVersion, maxPluginVer) && (
                            <span className="badge badge-warn">{t('devices.pluginOutdatedBadge')}</span>
                          )}
                        </span>
                        {member.note !== null && <span className="device-note">{member.note}</span>}
                      </button>
                    </td>
                    <td role="cell" className="device-cell-status" data-label={t('devices.status')}>
                      <span className="status-inline">
                        <span className="dot-row">
                          <span className={`dot ${status.dot}`} aria-hidden="true" />
                          {status.word}
                        </span>
                        {lastSeenText !== null && (
                          <span className="status-last-seen">
                            · {t('devices.lastSeen', { time: lastSeenText })}
                          </span>
                        )}
                      </span>
                    </td>
                    <td role="cell" className="device-cell-conn" data-label={t('devices.connections')}>
                      <div className="conn-summary">
                        {showConn ? (
                          <>
                            {direct > 0 && (
                              <span className="conn-chip">
                                <span className="dot ok" aria-hidden="true" />
                                {t('devices.directCount', { n: direct })}
                              </span>
                            )}
                            {relay > 0 && (
                              <span className="conn-chip">
                                <span className="dot warn" aria-hidden="true" />
                                {`${t('devices.relayCount', { n: relay })}${member.liveRelayKbps > 0 ? ` · ${formatRate(member.liveRelayKbps)}` : ''}`}
                              </span>
                            )}
                            {blocked > 0 && (
                              <span className="conn-chip">
                                <span className="dot danger" aria-hidden="true" />
                                {t('devices.blockedCount', { n: blocked })}
                              </span>
                            )}
                          </>
                        ) : (
                          <span className="muted">—</span>
                        )}
                      </div>
                    </td>
                    <td role="cell" className="device-cell-latency mono" data-label={t('devices.latency')}>
                      {latency}
                    </td>
                    <td role="cell" className="row-arrow" aria-hidden="true">
                      <ChevronIcon direction="right" size={14} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {ui.dialog === 'network-settings' && (
        <NetworkSettingsModal
          key={network.id}
          t={t}
          network={network}
          busy={busy}
          ui={ui}
          onUi={onUi}
          quota={quotaView}
          onClose={() => onUi({ dialog: null, confirmTarget: null })}
          onPatch={onPatchNetwork}
          onDelete={onDeleteNetwork}
          onRotate={onRotateInviteKey}
        />
      )}
    </section>
  );
}
