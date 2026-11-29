import { readJsonSafe } from './config.mjs';
import { writeSecretJson } from './env.mjs';

const MAX_RECENT_REQUESTS = 50;
const MAX_QUOTA_SNAPSHOTS = 30;

function emptyState(accountId = 'default') {
  return {
    version: 1,
    accountId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    tier: null,
    quotaUpdatedAt: null,
    latestQuota: null,
    totals: {
      requests: 0,
      chatRequests: 0,
      toolCallRequests: 0,
      imageRequests: 0,
      videoRequests: 0,
      errors: 0,
      policyRefusals: 0,
      quotaErrors: 0,
      promptTokens: 0,
      completionTokens: 0,
      reasoningTokens: 0,
      observedComputeUnitsUsed: 0,
    },
    byModel: {},
    quotaSnapshots: [],
    recentRequests: [],
  };
}

export class UsageTracker {
  constructor(usageFile, accountId = 'default') {
    this.usageFile = usageFile;
    this.accountId = accountId;
    const loaded = usageFile ? readJsonSafe(usageFile, null) : null;
    this.state = loaded && typeof loaded === 'object' ? { ...emptyState(accountId), ...loaded } : emptyState(accountId);
    if (!this.state.totals) this.state.totals = emptyState(accountId).totals;
    if (!this.state.byModel) this.state.byModel = {};
    if (!Array.isArray(this.state.quotaSnapshots)) this.state.quotaSnapshots = [];
    if (!Array.isArray(this.state.recentRequests)) this.state.recentRequests = [];
    this.state.accountId = accountId;
  }

  _persist() {
    this.state.updatedAt = new Date().toISOString();
    if (this.usageFile) {
      try {
        writeSecretJson(this.usageFile, this.state);
      } catch {
        // Never crash serving path if usage file write fails
      }
    }
  }

  recordRequest({
    endpoint = '/v1/chat/completions',
    model = 'unknown',
    status = 200,
    durationMs = 0,
    promptTokens = 0,
    completionTokens = 0,
    reasoningTokens = 0,
    isToolCall = false,
    errorCode = null,
  } = {}) {
    const t = this.state.totals;
    t.requests += 1;

    if (endpoint.includes('/images')) t.imageRequests += 1;
    else if (endpoint.includes('/videos')) t.videoRequests += 1;
    else t.chatRequests += 1;

    if (isToolCall) t.toolCallRequests += 1;

    if (status >= 400 || errorCode) {
      t.errors += 1;
      if (errorCode === 'content_policy_violation') t.policyRefusals += 1;
      if (errorCode === 'usage_limit_exceeded') t.quotaErrors += 1;
    }

    t.promptTokens += Number(promptTokens) || 0;
    t.completionTokens += Number(completionTokens) || 0;
    t.reasoningTokens += Number(reasoningTokens) || 0;

    const modelKey = String(model || 'unknown');
    if (!this.state.byModel[modelKey]) {
      this.state.byModel[modelKey] = {
        requests: 0,
        errors: 0,
        promptTokens: 0,
        completionTokens: 0,
        reasoningTokens: 0,
      };
    }
    const m = this.state.byModel[modelKey];
    m.requests += 1;
    if (status >= 400 || errorCode) m.errors += 1;
    m.promptTokens += Number(promptTokens) || 0;
    m.completionTokens += Number(completionTokens) || 0;
    m.reasoningTokens += Number(reasoningTokens) || 0;

    this.state.recentRequests.unshift({
      ts: new Date().toISOString(),
      endpoint,
      model: modelKey,
      status,
      durationMs: Math.round(Number(durationMs) || 0),
      promptTokens: Number(promptTokens) || 0,
      completionTokens: Number(completionTokens) || 0,
      reasoningTokens: Number(reasoningTokens) || 0,
      isToolCall: Boolean(isToolCall),
      ...(errorCode ? { errorCode } : {}),
    });
    if (this.state.recentRequests.length > MAX_RECENT_REQUESTS) {
      this.state.recentRequests.length = MAX_RECENT_REQUESTS;
    }

    this._persist();
  }

  recordQuotaSnapshot(quota, tier = null) {
    if (tier) this.state.tier = tier;
    if (!quota) {
      if (tier) this._persist();
      return;
    }

    const prevFive = this.state.latestQuota?.fiveHour;
    const nextFive = quota.fiveHour;
    if (
      prevFive?.remaining != null &&
      nextFive?.remaining != null &&
      prevFive.resetAt &&
      prevFive.resetAt === nextFive.resetAt &&
      prevFive.remaining > nextFive.remaining
    ) {
      this.state.totals.observedComputeUnitsUsed += prevFive.remaining - nextFive.remaining;
    }

    this.state.latestQuota = quota;
    this.state.quotaUpdatedAt = new Date().toISOString();
    this.state.quotaSnapshots.unshift({
      ts: this.state.quotaUpdatedAt,
      fiveHourRemaining: nextFive?.remaining ?? null,
      fiveHourTotal: nextFive?.total ?? null,
      weeklyRemaining: quota.weekly?.remaining ?? null,
      weeklyTotal: quota.weekly?.total ?? null,
    });
    if (this.state.quotaSnapshots.length > MAX_QUOTA_SNAPSHOTS) {
      this.state.quotaSnapshots.length = MAX_QUOTA_SNAPSHOTS;
    }

    this._persist();
  }

  getSummary() {
    return {
      accountId: this.state.accountId,
      tier: this.state.tier,
      updatedAt: this.state.updatedAt,
      quotaUpdatedAt: this.state.quotaUpdatedAt,
      totals: { ...this.state.totals },
      byModel: structuredClone(this.state.byModel),
      latestQuota: this.state.latestQuota ? structuredClone(this.state.latestQuota) : null,
      recentRequests: [...this.state.recentRequests],
    };
  }
}
