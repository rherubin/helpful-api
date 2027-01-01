/**
 * PushNotificationService
 *
 * Sends push notifications to user devices via Firebase Cloud Messaging
 * (FCM HTTP v1 API), powered by the firebase-admin SDK. Single FCM relay
 * handles iOS (via APNs), Android, and Web.
 *
 * Lifecycle: instantiated once at app startup in server.js and passed
 * explicitly to each route factory that needs it (createPairingRoutes,
 * createProgramRoutes, createProgramStepRoutes, createAdminRoutes). This
 * matches the convention used for authService, userModel, and the prompt
 * services — every dependency a router needs is visible at the call site
 * in setupRoutes(), no service-locator lookups via app.locals. Designed
 * to fail soft — if Firebase credentials are not set the service silently
 * no-ops every send and reports `skipped: true`, so the rest of the API
 * stays healthy in environments without push configured (local dev, PR
 * previews, CI).
 *
 * High-level API (use these from routes / background jobs):
 *   - sendToUser(userId, payload)     → fan out to all of one user's devices
 *   - sendToUsers(userIds, payload)   → fan out to many users' devices
 *
 * Low-level API (rarely needed directly):
 *   - sendToTokens(tokens, payload, fids) → push to specific raw token strings
 *
 * Targets: rows with is_fid set are Firebase Installation IDs and are sent in
 * `fids`. Older app versions still register legacy tokens, sent in `tokens`.
 *
 * Dead-token cleanup: FCM responses include per-token error codes when a
 * token is no longer registered or is invalid. The high-level methods
 * automatically delete those rows from device_tokens via the model so the
 * table stays healthy and we don't waste outbound calls next time.
 *
 * Configuration (env):
 *   FIREBASE_SERVICE_ACCOUNT_JSON   Full service account JSON (preferred)
 *   FIREBASE_SERVICE_ACCOUNT_PATH   Path to service account JSON file
 *   TEST_MOCK_PUSH=true             Force mock mode (no real FCM calls).
 *                                   Mirrors TEST_MOCK_LLM convention so test
 *                                   runs cost nothing and need no Firebase
 *                                   credentials configured.
 *
 * Tests inject a fake `messagingClient` directly via the constructor so
 * firebase-admin is never required during the unit suite.
 */

// Lazy-required only when we actually init real FCM. firebase-admin v14
// removed the legacy namespaced API (admin.apps, admin.credential,
// admin.messaging()), so use the modular entry points.
let firebaseAppModule = null;
let firebaseMessagingModule = null;

// FCM error codes that indicate a token or installation ID is permanently dead
// and should be purged from device_tokens. Other failures (auth, quota,
// transient, and server credential / project mismatches) are logged but rows
// are kept so a retry can succeed after the underlying issue is fixed.
//
// Deliberately NOT included:
//   - messaging/mismatched-credential — means the Admin SDK credential does
//     not match the token's Firebase project (or FCM API is misconfigured).
//     That is a server config problem; pruning would wipe valid tokens for
//     every user the next time any push is sent.
//   - Treat messaging/invalid-argument as dead only when the payload itself
//     is known-good (our _buildMessage coerces types). Per-token invalid
//     argument from FCM multicast almost always means a bad token string.
const FCM_DEAD_TOKEN_CODES = new Set([
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/installation-id-not-registered',
  'messaging/invalid-argument'
]);

// FCM hard cap for sendEachForMulticast. Larger fan-outs are chunked.
const MAX_TOKENS_PER_REQUEST = 500;

const { isMockFlagEnabled } = require('../config/runtimeEnv');

function parseDeviceTimestamp(value) {
  let time = NaN;
  if (value instanceof Date) {
    time = value.getTime();
  } else if (typeof value === 'string' && value.trim() !== '') {
    time = Date.parse(value);
  } else if (typeof value === 'number') {
    time = value;
  }
  return Number.isFinite(time) ? time : null;
}

class PushNotificationService {
  /**
   * @param {Object} options
   * @param {Object} options.deviceTokenModel  Required. Used to resolve user → tokens
   *                                           and to prune invalid tokens.
   * @param {Object} [options.messagingClient] Optional injected messaging client
   *                                           for tests. When supplied, Firebase
   *                                           is never initialized.
   * @param {Object} [options.logger]          Optional logger (defaults to console).
   */
  constructor({ deviceTokenModel, messagingClient = null, logger = console } = {}) {
    if (!deviceTokenModel) {
      throw new Error('PushNotificationService requires a deviceTokenModel');
    }

    this.deviceTokenModel = deviceTokenModel;
    this.logger = logger;
    this._messaging = null;
    this._configured = false;
    this._mockMode = false;

    if (messagingClient) {
      // Test path — never touch firebase-admin
      this._messaging = messagingClient;
      this._configured = true;
      this._mockMode = true;
      return;
    }

    if (isMockFlagEnabled('TEST_MOCK_PUSH')) {
      this._messaging = this._buildMockMessaging();
      this._configured = true;
      this._mockMode = true;
      this.logger.log('✅ PushNotificationService: TEST_MOCK_PUSH=true (no real FCM calls)');
      return;
    }

    try {
      this._initFirebase();
    } catch (err) {
      // Non-fatal: app continues to run, push sends become no-ops.
      this.logger.warn(`⚠️  PushNotificationService not configured: ${err.message}`);
      this._configured = false;
    }
  }

  isConfigured() {
    return this._configured;
  }

  isMockMode() {
    return this._mockMode;
  }

  _initFirebase() {
    if (!firebaseAppModule || !firebaseMessagingModule) {
      try {
        firebaseAppModule = require('firebase-admin/app');
        firebaseMessagingModule = require('firebase-admin/messaging');
      } catch (err) {
        throw new Error('firebase-admin package is not installed. Run: npm install firebase-admin');
      }
    }

    const credentials = this._loadCredentials();
    if (!credentials) {
      throw new Error('No Firebase service account configured (set FIREBASE_SERVICE_ACCOUNT_JSON or FIREBASE_SERVICE_ACCOUNT_PATH)');
    }

    // Reuse default app if it already exists (tests, hot reload, repeat init).
    const { initializeApp, getApps, getApp, cert } = firebaseAppModule;
    const app = getApps().length === 0
      ? initializeApp({ credential: cert(credentials) })
      : getApp();

    this._messaging = firebaseMessagingModule.getMessaging(app);
    this._configured = true;
    this.logger.log('✅ PushNotificationService initialized with Firebase Admin SDK (FCM)');
  }

  _loadCredentials() {
    const inlineJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    if (inlineJson) {
      try {
        return JSON.parse(inlineJson);
      } catch (err) {
        throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not valid JSON');
      }
    }

    const filePath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    if (filePath) {
      const fs = require('fs');
      let raw;
      try {
        raw = fs.readFileSync(filePath, 'utf8');
      } catch (err) {
        throw new Error(`FIREBASE_SERVICE_ACCOUNT_PATH unreadable: ${err.message}`);
      }
      try {
        return JSON.parse(raw);
      } catch (err) {
        throw new Error(`Service account at ${filePath} is not valid JSON`);
      }
    }

    return null;
  }

  /**
   * Mock messaging used when TEST_MOCK_PUSH=true is set on a running server.
   * Always returns "all success" so dev environments behave predictably.
   * Unit tests construct their own richer fakes via the messagingClient option.
   */
  _buildMockMessaging() {
    return {
      sendEachForMulticast: async (message) => {
        const targets = [...(message.tokens || []), ...(message.fids || [])];
        return {
          successCount: targets.length,
          failureCount: 0,
          responses: targets.map(() => ({
            success: true,
            messageId: `mock-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
          }))
        };
      }
    };
  }

  /**
   * Build an FCM-compatible MulticastMessage. data values must be strings,
   * so we coerce here to spare callers a footgun (FCM rejects non-string
   * data values with a confusing error).
   */
  _buildMessage(tokens, payload, fids = []) {
    const data = {};
    if (payload.data && typeof payload.data === 'object') {
      for (const [k, v] of Object.entries(payload.data)) {
        data[k] = v == null ? '' : String(v);
      }
    }

    const notification = {};
    if (payload.title) notification.title = String(payload.title);
    if (payload.body) notification.body = String(payload.body);
    if (payload.imageUrl) notification.imageUrl = String(payload.imageUrl);

    const message = { data };
    if (tokens.length > 0) message.tokens = tokens;
    if (fids.length > 0) message.fids = fids;
    if (Object.keys(notification).length > 0) {
      message.notification = notification;
    }

    // iOS-specific overrides via APNs payload
    const aps = {};
    if (payload.badge != null) aps.badge = Number(payload.badge);
    if (payload.sound) aps.sound = String(payload.sound);
    if (payload.apnsContentAvailable) aps['content-available'] = 1;
    if (Object.keys(aps).length > 0) {
      message.apns = { payload: { aps } };
    }

    // Android-specific overrides
    if (payload.android && typeof payload.android === 'object') {
      message.android = {};
      if (payload.android.priority) message.android.priority = payload.android.priority;
      if (payload.android.channelId) {
        message.android.notification = { channel_id: String(payload.android.channelId) };
      }
    }

    return message;
  }

  /**
   * Low-level send to a list of raw FCM device-token strings.
   * Entries also listed in `fids` are sent as Firebase Installation IDs.
   * Returns { successCount, failureCount, invalidTokens, skipped? }.
   * Invalid tokens are reported but NOT pruned here — the high-level
   * sendToUser/sendToUsers methods take care of pruning so direct callers
   * stay in control of cleanup.
   */
  async sendToTokens(tokens, payload, fids = []) {
    if (!this._configured) {
      this.logger.warn('PushNotificationService.sendToTokens called but service is not configured — skipping');
      return { successCount: 0, failureCount: 0, invalidTokens: [], skipped: true };
    }

    const rawTokens = Array.isArray(tokens) ? tokens : [];
    const rawFids = Array.isArray(fids) ? fids : [];
    if (rawTokens.length === 0 && rawFids.length === 0) {
      return { successCount: 0, failureCount: 0, invalidTokens: [] };
    }
    if (!payload || typeof payload !== 'object') {
      throw new Error('payload object is required');
    }
    if (!payload.title && !payload.body && !payload.data) {
      throw new Error('payload must include at least one of: title, body, data');
    }

    const validFids = rawFids.filter(t => typeof t === 'string' && t.length > 0);
    const uniqueTokens = [...new Set([...rawTokens, ...validFids].filter(t => typeof t === 'string' && t.length > 0))];
    if (uniqueTokens.length === 0) {
      return { successCount: 0, failureCount: 0, invalidTokens: [] };
    }

    const kind = (payload.data && payload.data.kind) || null;
    this.logger.log(`[push] sendToTokens → ${uniqueTokens.length} token(s)${kind ? `, kind=${kind}` : ''}`);

    let successCount = 0;
    let failureCount = 0;
    const invalidTokens = [];
    const successfulTokens = [];

    const fidSet = new Set(validFids);
    for (let i = 0; i < uniqueTokens.length; i += MAX_TOKENS_PER_REQUEST) {
      const slice = uniqueTokens.slice(i, i + MAX_TOKENS_PER_REQUEST);
      const legacy = slice.filter(t => !fidSet.has(t));
      const chunkFids = slice.filter(t => fidSet.has(t));
      // FCM reports responses for tokens first, then fids.
      const chunk = [...legacy, ...chunkFids];
      const message = this._buildMessage(legacy, payload, chunkFids);

      let result;
      try {
        result = await this._messaging.sendEachForMulticast(message);
      } catch (err) {
        this.logger.error(`[push] FCM call failed for chunk of ${chunk.length}: ${err.message}`);
        failureCount += chunk.length;
        continue;
      }

      successCount += result.successCount || 0;
      failureCount += result.failureCount || 0;

      (result.responses || []).forEach((resp, idx) => {
        const tok = chunk[idx];
        if (resp && resp.success) {
          successfulTokens.push(tok);
          return;
        }
        const error = resp && resp.error;
        if (!error) return;
        const code = error.code || (error.errorInfo && error.errorInfo.code);
        if (code && FCM_DEAD_TOKEN_CODES.has(code)) {
          invalidTokens.push(tok);
        } else {
          const preview = tok.slice(0, 12);
          this.logger.warn(`[push] send error for token ${preview}…: ${code || error.message || 'unknown'}`);
        }
      });
    }

    // Mark successfully delivered tokens as recently used so cleanup doesn't evict them
    if (successfulTokens.length > 0 && typeof this.deviceTokenModel.markDeviceTokensUsed === 'function') {
      try {
        await this.deviceTokenModel.markDeviceTokensUsed(successfulTokens);
      } catch (e) {
        this.logger.warn(`[push] Failed to mark ${successfulTokens.length} token(s) as used: ${e.message}`);
      }
    }

    if (successCount > 0 || failureCount > 0) {
      this.logger.log(`[push] result: ${successCount} success, ${failureCount} failure, ${invalidTokens.length} dead (pruned upstream)`);
    }

    return { successCount, failureCount, invalidTokens };
  }

  /**
   * Fan out a single payload to every device registered to a single user.
   * Auto-prunes any tokens FCM reports as dead.
   */
  async sendToUser(userId, payload) {
    if (!this._configured) {
      this.logger.warn(`[push] sendToUser(${userId}) skipped — service not configured`);
      return { successCount: 0, failureCount: 0, invalidTokens: [], skipped: true };
    }
    if (!userId) {
      throw new Error('userId is required');
    }

    const records = await this.deviceTokenModel.getUserDeviceTokensWithStrings(userId);
    if (!records || records.length === 0) {
      return { successCount: 0, failureCount: 0, invalidTokens: [] };
    }

    const targetRecords = this._selectTargets(records);
    const tokens = targetRecords.map(r => r.device_token).filter(Boolean);
    if (tokens.length === 0) {
      return { successCount: 0, failureCount: 0, invalidTokens: [] };
    }

    const kind = (payload.data && payload.data.kind) || null;
    this.logger.log(`[push] sendToUser(${userId}) → ${targetRecords.length} device(s)${kind ? `, kind=${kind}` : ''}`);

    const result = await this.sendToTokens(tokens, payload, this._fidsOf(targetRecords));
    if (result.invalidTokens.length > 0) {
      const pruned = await this._pruneInvalidTokens(result.invalidTokens);
      result.prunedCount = pruned;
    }
    return result;
  }

  /**
   * Fan out the same payload to every device of every user in `userIds`.
   * Auto-prunes invalid tokens. Returns aggregate counts only.
   */
  async sendToUsers(userIds, payload) {
    if (!this._configured) {
      this.logger.warn('[push] sendToUsers skipped — service not configured');
      return { successCount: 0, failureCount: 0, invalidTokens: [], skipped: true };
    }
    if (!Array.isArray(userIds) || userIds.length === 0) {
      return { successCount: 0, failureCount: 0, invalidTokens: [] };
    }

    const uniqueUserIds = [...new Set(userIds.filter(Boolean))];
    let records;
    if (typeof this.deviceTokenModel.getDeviceTokensForUsers === 'function') {
      records = await this.deviceTokenModel.getDeviceTokensForUsers(uniqueUserIds);
    } else {
      // Fallback: per-user lookup. Slower but avoids hard-coupling to the
      // bulk helper if a future model variant doesn't expose it.
      records = [];
      for (const id of uniqueUserIds) {
        const rs = await this.deviceTokenModel.getUserDeviceTokensWithStrings(id);
        if (rs) records.push(...rs);
      }
    }

    const targetRecords = this._selectTargets(records);
    const tokens = targetRecords.map(r => r.device_token).filter(Boolean);
    if (tokens.length === 0) {
      return { successCount: 0, failureCount: 0, invalidTokens: [] };
    }

    const kind = (payload.data && payload.data.kind) || null;
    this.logger.log(`[push] sendToUsers → ${uniqueUserIds.length} user(s), ${tokens.length} token(s)${kind ? `, kind=${kind}` : ''}`);

    const result = await this.sendToTokens(tokens, payload, this._fidsOf(targetRecords));
    if (result.invalidTokens.length > 0) {
      const pruned = await this._pruneInvalidTokens(result.invalidTokens);
      result.prunedCount = pruned;
    }
    return result;
  }

  /**
   * Prefer Firebase Installation IDs over legacy FCM registration tokens
   * within each (user_id, platform) group to prevent duplicate pushes after
   * a device upgrades without destructively deleting legacy rows.
   *
   * Use last_registered_at, not last_used_at: successful sends refresh
   * last_used_at for retention, which must not bring a leftover row back.
   * Compare with the latest FID so a device that upgrades after another
   * device on the same platform also stops receiving its legacy duplicates.
   * Re-registering an existing FID keeps its created_at and does not change
   * the cutoff.
   *
   * Trade-off: the server cannot tell a leftover legacy row from another
   * device still on the old app. Every legacy row last registered before the
   * newest FID is suppressed until that device registers again. Older mobile
   * apps register only on sign-in or when the token changes; weekly re-sync
   * was added together with FID support. Such a device can therefore miss
   * pushes indefinitely. Ambiguous cases keep the legacy row: equal
   * timestamps (DATETIME has one-second precision) and missing or invalid
   * dates, because a missed push is worse than a duplicate. The exact fix is
   * for the upgraded app to report its previous legacy token so that specific
   * row can be removed.
   */
  _selectTargets(records) {
    if (!Array.isArray(records) || records.length === 0) return [];
    const groups = new Map();
    for (const r of records) {
      if (!r || !r.device_token) continue;
      const key = `${r.user_id || ''}::${r.platform || ''}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(r);
    }
    const selected = [];
    for (const group of groups.values()) {
      const fidRows = group.filter(r => Boolean(r.is_fid));
      if (fidRows.length === 0) {
        selected.push(...group);
        continue;
      }
      selected.push(...fidRows);
      const fidCreated = fidRows.map(r => parseDeviceTimestamp(r.created_at));
      const latestFid = fidCreated.some(t => t === null) ? null : Math.max(...fidCreated);
      for (const r of group) {
        if (Boolean(r.is_fid)) continue;
        const lastRegistered = parseDeviceTimestamp(r.last_registered_at);
        // A missed push is worse than a duplicate: keep the legacy row when
        // either timestamp is missing or invalid, or when they are equal.
        if (latestFid === null || lastRegistered === null || lastRegistered >= latestFid) {
          selected.push(r);
        }
      }
    }
    return selected;
  }

  _fidsOf(records) {
    return (records || []).filter(r => r.is_fid && r.device_token).map(r => r.device_token);
  }

  async _pruneInvalidTokens(tokens) {
    let removed = 0;
    for (const t of tokens) {
      try {
        const count = await this.deviceTokenModel.removeDeviceTokenByString(t);
        removed += count || 0;
      } catch (err) {
        this.logger.warn(`Failed to prune invalid push token: ${err.message}`);
      }
    }
    if (removed > 0) {
      this.logger.log(`[push] pruned ${removed} dead device token(s)`);
    }
    return removed;
  }
}

module.exports = PushNotificationService;
