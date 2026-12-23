import type { SqlExecutor } from './sql-dialect.js';
import type {
  AdminUserPatch,
  BootstrapAdminInput,
  BootstrapAdminResult,
  CreateNetworkInput,
  CreateUserGroupInput,
  CreateUserInput,
  EffectiveUserQuota,
  EmailOtpIssued,
  EmailOtpPurpose,
  ExtendedSettingsPatch,
  ExtendedSystemSettings,
  GatewayStore,
  InviteLinkOptions,
  IssueEmailOtpInput,
  JoinAttemptInput,
  MemberProfilePatch,
  MemberRecord,
  NetworkMemberStats,
  NetworkPatch,
  NetworkRecord,
  PublicNetworkSummary,
  PwaMemberLookup,
  RelayLease,
  RelayLeaseRequest,
  RelayLedgerTotals,
  RelayUsageBatch,
  SessionIssued,
  SettingsPatch,
  SystemSettings,
  TelemetryUpdate,
  TransitionAction,
  UpdateUserGroupPatch,
  UserGroupRecord,
  UserRecord,
  VerifyEmailOtpInput,
} from './types.js';
import * as groupQuotaRepo from './repos/group-quota-repo.js';
import * as networkMemberRepo from './repos/network-member-repo.js';
import * as otpRepo from './repos/otp-repo.js';
import * as relayTelemetryRepo from './repos/relay-telemetry-repo.js';
import * as settingsRepo from './repos/settings-repo.js';
import * as userSessionRepo from './repos/user-session-repo.js';

export class RelationalGatewayStore implements GatewayStore {
  protected readonly executor: SqlExecutor;

  constructor(executor: SqlExecutor) {
    this.executor = executor;
  }

  getSettings(): Promise<SystemSettings> {
    return settingsRepo.getSettings(this.executor);
  }

  updateSettings(patch: SettingsPatch): Promise<SystemSettings> {
    return settingsRepo.updateSettings(this.executor, patch);
  }

  getExtendedSettings(): Promise<ExtendedSystemSettings> {
    return settingsRepo.getExtendedSettings(this.executor);
  }

  updateExtendedSettings(patch: ExtendedSettingsPatch): Promise<ExtendedSystemSettings> {
    return settingsRepo.updateExtendedSettings(this.executor, patch);
  }

  ensureBootstrapAdmin(input: BootstrapAdminInput): Promise<BootstrapAdminResult> {
    return userSessionRepo.ensureBootstrapAdmin(this.executor, input);
  }

  createUser(input: CreateUserInput): Promise<UserRecord> {
    return userSessionRepo.createUser(this.executor, input);
  }

  findUserByEmail(email: string): Promise<UserRecord | null> {
    return userSessionRepo.findUserByEmail(this.executor, email);
  }

  findUserById(id: string): Promise<UserRecord | null> {
    return userSessionRepo.findUserById(this.executor, id);
  }

  listUsers(): Promise<UserRecord[]> {
    return userSessionRepo.listUsers(this.executor);
  }

  setUserActive(userId: string, active: boolean): Promise<void> {
    return userSessionRepo.setUserActive(this.executor, userId, active);
  }

  updateUserByAdmin(userId: string, patch: AdminUserPatch): Promise<UserRecord> {
    return userSessionRepo.updateUserByAdmin(this.executor, userId, patch);
  }

  deleteUser(userId: string): Promise<void> {
    return userSessionRepo.deleteUser(this.executor, userId);
  }

  updateUserPassword(userId: string, passwordHash: string, keepTokenHash?: string): Promise<void> {
    return userSessionRepo.updateUserPassword(this.executor, userId, passwordHash, keepTokenHash);
  }

  updateUserEmail(userId: string, email: string, emailVerifiedAt: string | null): Promise<UserRecord> {
    return userSessionRepo.updateUserEmail(this.executor, userId, email, emailVerifiedAt);
  }

  deleteAllUserSessions(userId: string, exceptTokenHash?: string): Promise<number> {
    return userSessionRepo.deleteAllUserSessions(this.executor, userId, exceptTokenHash);
  }

  createSession(userId: string, ttlMs: number): Promise<SessionIssued> {
    return userSessionRepo.createSession(this.executor, userId, ttlMs);
  }

  getSessionUser(tokenHash: string, now: number): Promise<UserRecord | null> {
    return userSessionRepo.getSessionUser(this.executor, tokenHash, now);
  }

  deleteSession(tokenHash: string): Promise<void> {
    return userSessionRepo.deleteSession(this.executor, tokenHash);
  }

  pruneExpiredSessions(now: number): Promise<number> {
    return userSessionRepo.pruneExpiredSessions(this.executor, now);
  }

  listUserGroups(): Promise<UserGroupRecord[]> {
    return groupQuotaRepo.listUserGroups(this.executor);
  }

  getUserGroup(id: string): Promise<UserGroupRecord | null> {
    return groupQuotaRepo.getUserGroup(this.executor, id);
  }

  getUserGroupByCode(code: string): Promise<UserGroupRecord | null> {
    return groupQuotaRepo.getUserGroupByCode(this.executor, code);
  }

  createUserGroup(input: CreateUserGroupInput): Promise<UserGroupRecord> {
    return groupQuotaRepo.createUserGroup(this.executor, input);
  }

  updateUserGroup(id: string, patch: UpdateUserGroupPatch): Promise<UserGroupRecord> {
    return groupQuotaRepo.updateUserGroup(this.executor, id, patch);
  }

  deleteUserGroup(id: string): Promise<void> {
    return groupQuotaRepo.deleteUserGroup(this.executor, id);
  }

  resolveEffectiveUserQuota(userId: string, nowMs?: number): Promise<EffectiveUserQuota> {
    return groupQuotaRepo.resolveEffectiveUserQuota(this.executor, userId, nowMs);
  }

  resolveNetworkEffectiveQuota(networkId: string, nowMs?: number): Promise<EffectiveUserQuota> {
    return groupQuotaRepo.resolveNetworkEffectiveQuota(this.executor, networkId, nowMs);
  }

  getMonthlyRelayUsage(userId: string, yearMonth: string): Promise<number> {
    return groupQuotaRepo.getMonthlyRelayUsage(this.executor, userId, yearMonth);
  }

  listMonthlyRelayUsage(yearMonth: string): Promise<Map<string, number>> {
    return groupQuotaRepo.listMonthlyRelayUsage(this.executor, yearMonth);
  }

  reserveRelayLease(input: RelayLeaseRequest, nowMs?: number): Promise<RelayLease | null> {
    return relayTelemetryRepo.reserveRelayLease(this.executor, input, nowMs);
  }

  settleRelayBatch(input: RelayUsageBatch): Promise<RelayUsageBatch> {
    return relayTelemetryRepo.settleRelayBatch(this.executor, input);
  }

  getRelayLedgerTotals(ownerId: string, yearMonth: string): Promise<RelayLedgerTotals> {
    return relayTelemetryRepo.getRelayLedgerTotals(this.executor, ownerId, yearMonth);
  }

  issueEmailOtp(input: IssueEmailOtpInput): Promise<EmailOtpIssued> {
    return otpRepo.issueEmailOtp(this.executor, input);
  }

  clearEmailOtp(email: string, purpose: EmailOtpPurpose): Promise<void> {
    return otpRepo.clearEmailOtp(this.executor, email, purpose);
  }

  verifyAndConsumeEmailOtp(input: VerifyEmailOtpInput): Promise<void> {
    return otpRepo.verifyAndConsumeEmailOtp(this.executor, input);
  }

  pruneExpiredOtps(nowMs: number): Promise<number> {
    return otpRepo.pruneExpiredOtps(this.executor, nowMs);
  }

  createNetwork(input: CreateNetworkInput): Promise<NetworkRecord> {
    return networkMemberRepo.createNetwork(this.executor, input);
  }

  listNetworksByOwner(ownerId: string): Promise<NetworkRecord[]> {
    return networkMemberRepo.listNetworksByOwner(this.executor, ownerId);
  }

  countNetworksByOwner(): Promise<Map<string, number>> {
    return networkMemberRepo.countNetworksByOwner(this.executor);
  }

  listPublicNetworks(): Promise<PublicNetworkSummary[]> {
    return networkMemberRepo.listPublicNetworks(this.executor);
  }

  getNetwork(id: string): Promise<NetworkRecord | null> {
    return networkMemberRepo.getNetwork(this.executor, id);
  }

  updateNetwork(id: string, patch: NetworkPatch): Promise<NetworkRecord | null> {
    return networkMemberRepo.updateNetwork(this.executor, id, patch);
  }

  rotateNetworkJoinKey(id: string, newJoinKeyEnc: string, options?: InviteLinkOptions): Promise<void> {
    return networkMemberRepo.rotateNetworkJoinKey(this.executor, id, newJoinKeyEnc, options);
  }

  deleteNetwork(id: string): Promise<void> {
    return networkMemberRepo.deleteNetwork(this.executor, id);
  }

  upsertMemberJoinAttempt(input: JoinAttemptInput): Promise<MemberRecord | null> {
    return networkMemberRepo.upsertMemberJoinAttempt(this.executor, input);
  }

  transitionMemberStatus(
    networkId: string,
    nodeId: string,
    action: TransitionAction,
    maxPeersCap?: number,
  ): Promise<MemberRecord> {
    return networkMemberRepo.transitionMemberStatus(this.executor, networkId, nodeId, action, maxPeersCap);
  }

  updateMemberProfile(networkId: string, nodeId: string, patch: MemberProfilePatch): Promise<MemberRecord> {
    return networkMemberRepo.updateMemberProfile(this.executor, networkId, nodeId, patch);
  }

  removeMember(networkId: string, nodeId: string): Promise<void> {
    return networkMemberRepo.removeMember(this.executor, networkId, nodeId);
  }

  listMembers(networkId: string): Promise<MemberRecord[]> {
    return networkMemberRepo.listMembers(this.executor, networkId);
  }

  sumCumulativeRelayBytes(): Promise<number> {
    return networkMemberRepo.sumCumulativeRelayBytes(this.executor);
  }

  countNetworkMemberStats(networkIds: ReadonlyArray<string>): Promise<Map<string, NetworkMemberStats>> {
    return networkMemberRepo.countNetworkMemberStats(this.executor, networkIds);
  }

  findMemberByPwaLabel(label: string): Promise<PwaMemberLookup | null> {
    return networkMemberRepo.findMemberByPwaLabel(this.executor, label);
  }

  findMemberByHostedRouteId(routeId: string): Promise<PwaMemberLookup | null> {
    return networkMemberRepo.findMemberByHostedRouteId(this.executor, routeId);
  }

  flushMemberTelemetry(updates: TelemetryUpdate[]): Promise<void> {
    return relayTelemetryRepo.flushMemberTelemetry(this.executor, updates);
  }

  close(): Promise<void> {
    return this.executor.close();
  }
}
