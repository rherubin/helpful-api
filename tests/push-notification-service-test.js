/**
 * PushNotificationService Unit Test Suite
 *
 * Pure unit tests for services/PushNotificationService.js. These tests
 * never load firebase-admin and never touch the database — both
 * dependencies are injected as fakes via the constructor:
 *   - `messagingClient`     stand-in for admin.messaging()
 *   - `deviceTokenModel`    stand-in for models/DeviceToken.js
 *
 * Coverage:
 *   - Construction without messaging client (not configured) and with one (configured)
 *   - sendToTokens: empty/invalid input handling, payload validation
 *   - sendToTokens: success counts, deduplication, FCM error code → invalidTokens
 *   - sendToTokens: chunking past the FCM 500-token cap
 *   - sendToTokens: FCM throw handling (entire chunk counted as failed)
 *   - sendToUser: looks up tokens via the model, sends, prunes invalid
 *   - sendToUser: no-op when user has no devices
 *   - sendToUsers: aggregates across multiple users
 *   - Payload builder: data coercion to strings, APNs (badge/sound), Android (priority/channel)
 *   - When not configured every send returns { skipped: true } and never calls FCM
 *
 * Run with: node tests/push-notification-service-test.js
 */

const PushNotificationService = require('../services/PushNotificationService');

// ─────────────────────────────────────────────────────────────────────────
// Test doubles
// ─────────────────────────────────────────────────────────────────────────

/**
 * Build a fake messaging client that records every call and returns either:
 *   - a default "all success" response, or
 *   - a queued response from `client.__queue`.
 * Tests can also override behavior by replacing `client.sendEachForMulticast`.
 */
function buildFakeMessaging() {
  const client = {
    __sentCalls: [],
    __queue: [],
    sendEachForMulticast: async (message) => {
      client.__sentCalls.push(message);
      if (client.__queue.length > 0) {
        const queued = client.__queue.shift();
        if (typeof queued === 'function') return queued(message);
        return queued;
      }
      const targets = [...(message.tokens || []), ...(message.fids || [])];
      return {
        successCount: targets.length,
        failureCount: 0,
        responses: targets.map(() => ({
          success: true,
          messageId: 'mock-msg-id'
        }))
      };
    }
  };
  return client;
}

/**
 * Build a fake DeviceToken model that lets each test seed per-user token
 * lists and records every prune-by-string call.
 */
function buildFakeDeviceTokenModel(seed = {}) {
  const userIdToTokens = new Map(Object.entries(seed));
  return {
    __removedTokens: [],
    async getUserDeviceTokensWithStrings(userId) {
      const tokens = userIdToTokens.get(userId) || [];
      return tokens.map((tok, idx) => ({
        id: `rec-${userId}-${idx}`,
        user_id: userId,
        device_token: tok,
        platform: 'ios',
        created_at: new Date(),
        updated_at: new Date()
      }));
    },
    async getDeviceTokensForUsers(userIds) {
      const out = [];
      for (const id of userIds) {
        const rs = await this.getUserDeviceTokensWithStrings(id);
        out.push(...rs);
      }
      return out;
    },
    async removeDeviceTokenByString(tokenString) {
      this.__removedTokens.push(tokenString);
      let removed = 0;
      for (const [uid, tokens] of userIdToTokens.entries()) {
        const next = tokens.filter(t => t !== tokenString);
        if (next.length !== tokens.length) {
          removed += tokens.length - next.length;
          userIdToTokens.set(uid, next);
        }
      }
      return removed;
    }
  };
}

/** Suppresses noisy log output during tests but keeps a captured trace. */
function buildSilentLogger() {
  const logger = {
    __log: [],
    log:   (...args) => logger.__log.push(['log',   args.join(' ')]),
    warn:  (...args) => logger.__log.push(['warn',  args.join(' ')]),
    error: (...args) => logger.__log.push(['error', args.join(' ')])
  };
  return logger;
}

function deadTokenError() {
  return { code: 'messaging/registration-token-not-registered', message: 'Token unregistered' };
}

function deadFidError() {
  return { code: 'messaging/installation-id-not-registered', message: 'Installation ID unregistered' };
}

function transientError() {
  return { code: 'messaging/server-unavailable', message: 'Try again later' };
}

function mismatchedCredentialError() {
  return {
    code: 'messaging/mismatched-credential',
    message: 'The credential used to authenticate this SDK does not have permission to send messages to the device corresponding to the provided registration token.'
  };
}

// ─────────────────────────────────────────────────────────────────────────
// Runner
// ─────────────────────────────────────────────────────────────────────────

class PushNotificationServiceTestRunner {
  constructor() {
    this.testResults = { passed: 0, failed: 0, total: 0 };
  }

  log(message, type = 'info') {
    const timestamp = new Date().toISOString();
    const prefix = { info: '📝', pass: '✅', fail: '❌', warn: '⚠️', section: '📲' }[type] || '📝';
    console.log(`${prefix} [${timestamp}] ${message}`);
  }

  assert(condition, name, detail) {
    this.testResults.total++;
    if (condition) {
      this.testResults.passed++;
      this.log(`${name} - PASSED${detail ? ' — ' + detail : ''}`, 'pass');
    } else {
      this.testResults.failed++;
      this.log(`${name} - FAILED${detail ? ' — ' + detail : ''}`, 'fail');
    }
  }

  buildService(modelSeed = {}) {
    const messaging = buildFakeMessaging();
    const model = buildFakeDeviceTokenModel(modelSeed);
    const logger = buildSilentLogger();
    const service = new PushNotificationService({
      deviceTokenModel: model,
      messagingClient: messaging,
      logger
    });
    return { service, messaging, model, logger };
  }

  // ───────────────────────────────────────────────────────────────────
  // Construction
  // ───────────────────────────────────────────────────────────────────
  async runConstructionTests() {
    this.log('Construction', 'section');

    // Throws if no model passed
    let threw = false;
    try {
      new PushNotificationService({});
    } catch (err) {
      threw = err && /deviceTokenModel/.test(err.message);
    }
    this.assert(threw, 'Constructor throws when deviceTokenModel is missing');

    // Configured when messagingClient is injected
    const { service } = this.buildService();
    this.assert(service.isConfigured() === true, 'isConfigured() === true with injected messagingClient');
    this.assert(service.isMockMode() === true, 'isMockMode() === true with injected messagingClient');

    // Not configured when no messagingClient AND no env credentials AND no TEST_MOCK_PUSH
    const previousMockEnv = process.env.TEST_MOCK_PUSH;
    const previousJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    const previousPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    delete process.env.TEST_MOCK_PUSH;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    try {
      const unconfigured = new PushNotificationService({
        deviceTokenModel: buildFakeDeviceTokenModel(),
        logger: buildSilentLogger()
      });
      this.assert(
        unconfigured.isConfigured() === false,
        'isConfigured() === false when no client/credentials/env-mock present'
      );
    } finally {
      if (previousMockEnv !== undefined) process.env.TEST_MOCK_PUSH = previousMockEnv;
      if (previousJson !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = previousJson;
      if (previousPath !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_PATH = previousPath;
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // sendToTokens — input handling
  // ───────────────────────────────────────────────────────────────────
  async runSendToTokensInputTests() {
    this.log('sendToTokens — input validation', 'section');
    const { service, messaging } = this.buildService();

    // Empty token array
    const empty = await service.sendToTokens([], { title: 't', body: 'b' });
    this.assert(empty.successCount === 0 && empty.failureCount === 0, 'Empty tokens array → no-op');
    this.assert(messaging.__sentCalls.length === 0, 'Empty tokens array → FCM not called');

    // Non-array
    const nonArray = await service.sendToTokens('not-an-array', { title: 't', body: 'b' });
    this.assert(nonArray.successCount === 0 && nonArray.failureCount === 0, 'Non-array tokens → no-op');

    // Missing payload
    let threw = false;
    try { await service.sendToTokens(['tok-1'], null); } catch (e) { threw = true; }
    this.assert(threw, 'Missing payload throws');

    // Empty payload (no title, body, or data)
    threw = false;
    try { await service.sendToTokens(['tok-1'], {}); } catch (e) { threw = true; }
    this.assert(threw, 'Empty payload (no title/body/data) throws');

    // Payload with only data (no title/body) is allowed (silent data push)
    const onlyData = await service.sendToTokens(['tok-only-data-12345'], { data: { kind: 'silent' } });
    this.assert(onlyData.successCount === 1, 'Payload with only data is allowed (silent push)');
  }

  // ───────────────────────────────────────────────────────────────────
  // sendToTokens — happy path + dedupe + filtering
  // ───────────────────────────────────────────────────────────────────
  async runSendToTokensHappyPathTests() {
    this.log('sendToTokens — happy path', 'section');
    const { service, messaging } = this.buildService();

    const tokens = ['tok-a-aaaaaa', 'tok-b-bbbbbb', 'tok-a-aaaaaa', '', null, 'tok-c-cccccc'];
    const result = await service.sendToTokens(tokens, { title: 'Hello', body: 'World' });

    this.assert(messaging.__sentCalls.length === 1, 'Single FCM call for ≤500 tokens');
    const sent = messaging.__sentCalls[0];
    this.assert(
      Array.isArray(sent.tokens) && sent.tokens.length === 3,
      'Duplicates and empty/null tokens are filtered',
      `tokens sent = ${sent.tokens.length}`
    );
    this.assert(result.successCount === 3, 'successCount reflects sent count', `got ${result.successCount}`);
    this.assert(result.failureCount === 0, 'failureCount === 0 on full success');
    this.assert(Array.isArray(result.invalidTokens) && result.invalidTokens.length === 0, 'No invalidTokens on success');
    this.assert(sent.notification.title === 'Hello', 'Built notification.title');
    this.assert(sent.notification.body === 'World', 'Built notification.body');
  }

  // ───────────────────────────────────────────────────────────────────
  // sendToTokens — invalid token codes pruning candidates
  // ───────────────────────────────────────────────────────────────────
  async runSendToTokensInvalidCodesTests() {
    this.log('sendToTokens — invalidTokens detection', 'section');
    const { service, messaging } = this.buildService();

    messaging.__queue.push({
      successCount: 1,
      failureCount: 2,
      responses: [
        { success: true, messageId: 'm-1' },
        { success: false, error: deadTokenError() },
        { success: false, error: transientError() }
      ]
    });

    const result = await service.sendToTokens(
      ['tok-good-aaaaaaa', 'tok-dead-bbbbbbb', 'tok-flaky-cccccc'],
      { title: 't', body: 'b' }
    );

    this.assert(result.successCount === 1, 'successCount === 1');
    this.assert(result.failureCount === 2, 'failureCount === 2');
    this.assert(
      result.invalidTokens.length === 1 && result.invalidTokens[0] === 'tok-dead-bbbbbbb',
      'Only dead-token-coded failures are added to invalidTokens',
      `invalidTokens = ${JSON.stringify(result.invalidTokens)}`
    );

    // mismatched-credential is a server/project config failure — must NOT mark
    // tokens dead, or a bad FIREBASE_SERVICE_ACCOUNT_* deploy wipes device_tokens.
    {
      const { service: svc2, messaging: msg2, model: model2 } = this.buildService({
        'user-miscfg': ['tok-valid-but-wrong-project-xx']
      });
      msg2.__queue.push({
        successCount: 0,
        failureCount: 1,
        responses: [
          { success: false, error: mismatchedCredentialError() }
        ]
      });
      const miscfg = await svc2.sendToUser('user-miscfg', { title: 't', body: 'b' });
      this.assert(
        miscfg.invalidTokens.length === 0,
        'mismatched-credential → not treated as dead token',
        `invalidTokens = ${JSON.stringify(miscfg.invalidTokens)}`
      );
      this.assert(
        model2.__removedTokens.length === 0,
        'mismatched-credential → device token NOT pruned'
      );
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // sendToTokens — chunking at FCM 500-token cap
  // ───────────────────────────────────────────────────────────────────
  async runSendToTokensChunkingTests() {
    this.log('sendToTokens — chunking at 500', 'section');
    const { service, messaging } = this.buildService();

    const tokens = Array.from({ length: 1100 }, (_, i) => `tok-${String(i).padStart(6, '0')}-xxxxxxxxxx`);
    const result = await service.sendToTokens(tokens, { title: 'Bulk', body: 'send' });

    this.assert(messaging.__sentCalls.length === 3, 'Chunked into 3 FCM calls', `calls = ${messaging.__sentCalls.length}`);
    this.assert(messaging.__sentCalls[0].tokens.length === 500, 'First chunk = 500');
    this.assert(messaging.__sentCalls[1].tokens.length === 500, 'Second chunk = 500');
    this.assert(messaging.__sentCalls[2].tokens.length === 100, 'Third chunk = 100 (remainder)');
    this.assert(result.successCount === 1100, 'Aggregated successCount = 1100', `got ${result.successCount}`);
  }

  // ───────────────────────────────────────────────────────────────────
  // sendToTokens — FCM throws on a chunk
  // ───────────────────────────────────────────────────────────────────
  async runSendToTokensThrowTests() {
    this.log('sendToTokens — FCM throw counted as full-chunk failure', 'section');
    const { service, messaging } = this.buildService();

    messaging.sendEachForMulticast = async () => {
      throw new Error('simulated FCM outage');
    };

    const result = await service.sendToTokens(
      ['tok-x-aaaaa', 'tok-y-bbbbb'],
      { title: 't', body: 'b' }
    );

    this.assert(result.successCount === 0, 'successCount === 0 when FCM throws');
    this.assert(result.failureCount === 2, 'failureCount counts every token in the failed chunk');
    this.assert(result.invalidTokens.length === 0, 'invalidTokens empty when call itself failed');
  }

  // ───────────────────────────────────────────────────────────────────
  // sendToUser — model lookup + auto-prune
  // ───────────────────────────────────────────────────────────────────
  async runSendToUserTests() {
    this.log('sendToUser — model lookup + auto-prune', 'section');

    // No devices registered → no-op without FCM call
    {
      const { service, messaging, model } = this.buildService({ 'user-empty': [] });
      const result = await service.sendToUser('user-empty', { title: 't', body: 'b' });
      this.assert(result.successCount === 0 && result.failureCount === 0, 'User with no devices → no-op');
      this.assert(messaging.__sentCalls.length === 0, 'User with no devices → FCM not called');
      this.assert(model.__removedTokens.length === 0, 'User with no devices → no prune calls');
    }

    // Three devices, one dead → FCM called once, dead one pruned
    {
      const { service, messaging, model } = this.buildService({
        'user-1': ['tok-good-aaaaaa', 'tok-dead-bbbbbb', 'tok-also-good-c']
      });
      messaging.__queue.push({
        successCount: 2,
        failureCount: 1,
        responses: [
          { success: true,  messageId: 'm-1' },
          { success: false, error: deadTokenError() },
          { success: true,  messageId: 'm-2' }
        ]
      });

      const result = await service.sendToUser('user-1', { title: 'Hi', body: 'There' });
      this.assert(result.successCount === 2, 'sendToUser successCount === 2');
      this.assert(result.failureCount === 1, 'sendToUser failureCount === 1');
      this.assert(result.prunedCount === 1, 'sendToUser pruned exactly 1 dead token', `prunedCount = ${result.prunedCount}`);
      this.assert(
        model.__removedTokens.length === 1 && model.__removedTokens[0] === 'tok-dead-bbbbbb',
        'Model.removeDeviceTokenByString called with the dead token only'
      );
    }

    // Missing userId throws
    {
      const { service } = this.buildService();
      let threw = false;
      try { await service.sendToUser('', { title: 't', body: 'b' }); } catch (e) { threw = true; }
      this.assert(threw, 'sendToUser throws when userId is empty');
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // sendToUsers — multi-user fan-out
  // ───────────────────────────────────────────────────────────────────
  async runSendToUsersTests() {
    this.log('sendToUsers — multi-user fan-out', 'section');

    const { service, messaging, model } = this.buildService({
      'user-a': ['tok-a-1-aaaaaaaa', 'tok-a-2-aaaaaaaa'],
      'user-b': ['tok-b-1-bbbbbbbb'],
      'user-c': []
    });

    const result = await service.sendToUsers(['user-a', 'user-b', 'user-c'], { title: 'Group', body: 'Ping' });

    this.assert(messaging.__sentCalls.length === 1, 'sendToUsers issues 1 FCM call (single chunk)');
    const sent = messaging.__sentCalls[0];
    this.assert(sent.tokens.length === 3, 'sendToUsers fanned out to 3 tokens', `got ${sent.tokens.length}`);
    this.assert(result.successCount === 3, 'sendToUsers aggregate successCount === 3');
    this.assert(model.__removedTokens.length === 0, 'No prune calls when no dead tokens');

    // Empty userIds → no-op
    const empty = await service.sendToUsers([], { title: 't', body: 'b' });
    this.assert(empty.successCount === 0, 'Empty userIds → no-op');
  }

  // ───────────────────────────────────────────────────────────────────
  // Firebase Installation IDs
  // ───────────────────────────────────────────────────────────────────
  async runFidTests() {
    this.log('Firebase Installation IDs', 'section');
    const fid = 'cFidFidFidFidFidFidFid';
    const legacy = 'legacy-token-aaaaaaaa';
    const withFids = (model) => {
      const original = model.getUserDeviceTokensWithStrings;
      model.getUserDeviceTokensWithStrings = async (userId) =>
        (await original(userId)).map(r => ({
          ...r,
          is_fid: r.device_token === fid ? 1 : 0,
          created_at: new Date('2026-12-20T12:00:00Z'),
          last_used_at: new Date('2026-12-19T12:00:00Z'),
          last_registered_at: new Date('2026-12-19T12:00:00Z')
        }));
    };

    {
      const { service, messaging, model } = this.buildService({ 'user-1': [fid] });
      withFids(model);
      const result = await service.sendToUser('user-1', { title: 'Hi' });
      const sent = messaging.__sentCalls[0];
      this.assert(sent.fids && sent.fids[0] === fid, 'FID is sent in fids');
      this.assert(sent.tokens === undefined, 'FID-only send omits tokens');
      this.assert(result.successCount === 1, 'FID send succeeds');
    }

    {
      const { service, messaging, model } = this.buildService({ 'user-1': [fid], 'user-2': [legacy] });
      withFids(model);
      messaging.__queue.push({
        successCount: 1,
        failureCount: 1,
        responses: [{ success: true, messageId: 'm-1' }, { success: false, error: deadFidError() }]
      });
      await service.sendToUsers(['user-1', 'user-2'], { title: 'Hi' });
      const sent = messaging.__sentCalls[0];
      this.assert(sent.tokens[0] === legacy && sent.fids[0] === fid, 'Mixed send splits tokens and fids');
      this.assert(
        model.__removedTokens.length === 1 && model.__removedTokens[0] === fid,
        'Dead FID is pruned after tokens-then-fids response mapping'
      );
    }

    {
      const { service, messaging, model } = this.buildService({ 'user-1': [fid] });
      withFids(model);
      messaging.__queue.push({
        successCount: 0,
        failureCount: 1,
        responses: [{ success: false, error: deadFidError() }]
      });
      const result = await service.sendToUser('user-1', { title: 'Hi' });
      this.assert(result.invalidTokens[0] === fid, 'Unregistered FID is reported invalid');
      this.assert(
        model.__removedTokens.length === 1 && model.__removedTokens[0] === fid,
        'Unregistered FID is pruned'
      );
    }

    // P3: sendToTokens([], payload, fids) sends FIDs instead of returning early
    {
      const { service, messaging } = this.buildService();
      const result = await service.sendToTokens([], { title: 'Hi' }, [fid]);
      const sent = messaging.__sentCalls[0];
      this.assert(messaging.__sentCalls.length === 1, 'sendToTokens([], payload, [fid]) invokes FCM');
      this.assert(sent && sent.fids && sent.fids[0] === fid && sent.tokens === undefined, 'sendToTokens([], payload, [fid]) sends only fids');
      this.assert(result.successCount === 1, 'sendToTokens([], payload, [fid]) reports successCount === 1');
    }

    {
      const { service, messaging } = this.buildService();
      const result = await service.sendToTokens([legacy], { title: 'Hi' }, [fid]);
      const sent = messaging.__sentCalls[0];
      this.assert(
        sent && sent.tokens?.[0] === legacy && sent.fids?.[0] === fid,
        'sendToTokens([legacy], payload, [fid]) sends both legacy token and FID'
      );
      this.assert(result.successCount === 2, 'sendToTokens([legacy], payload, [fid]) reports successCount === 2');
    }

    // P1: prefer FIDs over legacy tokens per (user_id, platform) to avoid duplicate pushes after upgrade
    {
      const { service, messaging, model } = this.buildService({ 'user-1': [legacy, fid] });
      withFids(model);
      const result = await service.sendToUser('user-1', { title: 'Hi' });
      const sent = messaging.__sentCalls[0];
      this.assert(sent && sent.fids?.length === 1 && sent.fids[0] === fid, 'Same user+platform prefers FID over legacy');
      this.assert(sent && sent.tokens === undefined, 'Same user+platform suppresses legacy token when FID exists');
      this.assert(result.successCount === 1, 'Upgraded user receives 1 push, not 2');
    }

    // P1: different platforms on the same user keep legacy on the un-upgraded platform
    {
      const { service, messaging, model } = this.buildService();
      model.getUserDeviceTokensWithStrings = async (userId) => [
        { id: '1', user_id: userId, device_token: fid, platform: 'ios', is_fid: 1 },
        { id: '2', user_id: userId, device_token: legacy, platform: 'android', is_fid: 0 }
      ];
      const result = await service.sendToUser('user-1', { title: 'Hi' });
      const sent = messaging.__sentCalls[0];
      this.assert(
        sent && sent.fids?.[0] === fid && sent.tokens?.[0] === legacy,
        'FID on ios does not suppress legacy token on android'
      );
      this.assert(result.successCount === 2, 'Both platforms receive push');
    }

    // P1: multiple upgraded devices on the same platform all receive pushes
    {
      const fid2 = 'cFidFidFidFidFidFidFi2';
      const { service, messaging, model } = this.buildService();
      model.getUserDeviceTokensWithStrings = async (userId) => [
        { id: '1', user_id: userId, device_token: fid, platform: 'ios', is_fid: 1, created_at: new Date('2026-12-20T12:00:00Z') },
        { id: '2', user_id: userId, device_token: fid2, platform: 'ios', is_fid: 1, created_at: new Date('2026-12-22T12:00:00Z') },
        { id: '3', user_id: userId, device_token: legacy, platform: 'ios', is_fid: 0, last_used_at: new Date('2026-12-19T12:00:00Z'), last_registered_at: new Date('2026-12-19T12:00:00Z') }
      ];
      const result = await service.sendToUser('user-1', { title: 'Hi' });
      const sent = messaging.__sentCalls[0];
      this.assert(
        sent && sent.fids?.length === 2 && sent.tokens === undefined,
        'Multiple FIDs on same platform all send while legacy is suppressed'
      );
      this.assert(result.successCount === 2, 'Both upgraded devices receive push');
    }

    // P1: sendToUsers applies per-(user_id, platform) preference independently per user
    {
      const legacy2 = 'legacy-token-bbbbbbbb';
      const { service, messaging, model } = this.buildService();
      model.getDeviceTokensForUsers = async () => [
        { id: '1', user_id: 'user-1', device_token: fid, platform: 'ios', is_fid: 1, created_at: new Date('2026-12-20T12:00:00Z') },
        { id: '2', user_id: 'user-1', device_token: legacy, platform: 'ios', is_fid: 0, last_used_at: new Date('2026-12-19T12:00:00Z'), last_registered_at: new Date('2026-12-19T12:00:00Z') },
        { id: '3', user_id: 'user-2', device_token: legacy2, platform: 'ios', is_fid: 0 }
      ];
      const result = await service.sendToUsers(['user-1', 'user-2'], { title: 'Hi' });
      const sent = messaging.__sentCalls[0];
      this.assert(
        sent && sent.fids?.length === 1 && sent.fids[0] === fid && sent.tokens?.length === 1 && sent.tokens[0] === legacy2,
        'sendToUsers suppresses user-1 legacy while still sending to user-2 legacy'
      );
      this.assert(result.successCount === 2, 'sendToUsers delivers 1 push per user');
    }

    // Mixed versions: retain legacy devices registered at or after the latest FID was created
    {
      const fid2 = 'cFidFidFidFidFidFidFi2';
      const d = (day) => new Date(`2026-12-${day}T12:00:00Z`);
      const cases = [
        { name: 'second old-app device kept after re-registering', fidCreated: d(20), legacyRegistered: d(21), keep: true },
        { name: 'second device registered after latest FID is kept', fidCreated: '2026-12-20T12:00:00Z', secondFidCreated: '2026-12-22T12:00:00Z', legacyRegistered: '2026-12-23T12:00:00Z', keep: true },
        { name: 'second device upgraded later suppresses its leftover legacy token', fidCreated: '2026-12-20T12:00:00Z', secondFidCreated: '2026-12-22T12:00:00Z', legacyRegistered: '2026-12-21T12:00:00Z', keep: false },
        { name: 'legacy registered before FID is suppressed', fidCreated: d(20), legacyRegistered: d(19), keep: false },
        { name: 'legacy refreshed by a send stays suppressed', fidCreated: d(20), legacyRegistered: d(19), legacyUsed: d(23), keep: false },
        { name: 'legacy registered in the same second as FID is kept', fidCreated: d(20), legacyRegistered: d(20), keep: true },
        { name: 'legacy registered in the same second as latest FID is kept', fidCreated: d(20), secondFidCreated: d(22), legacyRegistered: d(22), keep: true },
        { name: 'legacy registered one second before FID is suppressed', fidCreated: d(20), legacyRegistered: new Date('2026-12-20T11:59:59Z'), keep: false },
        { name: 'missing legacy last_registered_at keeps legacy', fidCreated: d(20), legacyRegistered: undefined, keep: true },
        { name: 'null legacy last_registered_at keeps legacy', fidCreated: d(20), legacyRegistered: null, keep: true },
        { name: 'null FID created_at keeps legacy', fidCreated: null, legacyRegistered: d(19), keep: true },
        { name: 'missing FID created_at keeps legacy', fidCreated: undefined, legacyRegistered: d(19), keep: true },
        { name: 'invalid legacy last_registered_at keeps legacy', fidCreated: d(20), legacyRegistered: new Date('invalid'), keep: true },
        { name: 'invalid legacy last_registered_at string keeps legacy', fidCreated: d(20), legacyRegistered: 'not-a-date', keep: true },
        { name: 'invalid FID created_at keeps legacy', fidCreated: 'not-a-date', legacyRegistered: d(19), keep: true },
        { name: 'null second FID created_at keeps legacy', fidCreated: d(20), secondFidCreated: null, legacyRegistered: d(19), keep: true },
        { name: 'invalid second FID created_at keeps legacy', fidCreated: d(20), secondFidCreated: 'not-a-date', legacyRegistered: d(19), keep: true }
      ];

      for (const method of ['sendToUser', 'sendToUsers']) {
        for (const c of cases) {
          const { service, messaging, model } = this.buildService();
          const rows = [
            { id: '1', user_id: 'user-1', device_token: legacy, platform: 'ios', is_fid: 0, created_at: new Date('2026-12-01T12:00:00Z'),
              last_used_at: 'legacyUsed' in c ? c.legacyUsed : c.legacyRegistered, last_registered_at: c.legacyRegistered },
            { id: '2', user_id: 'user-1', device_token: fid2, platform: 'ios', is_fid: 1,
              created_at: 'secondFidCreated' in c ? c.secondFidCreated : new Date('2026-12-10T12:00:00Z') },
            { id: '3', user_id: 'user-1', device_token: fid, platform: 'ios', is_fid: 1, created_at: c.fidCreated }
          ];
          model.getUserDeviceTokensWithStrings = async () => rows;
          model.getDeviceTokensForUsers = async () => rows;
          const result = await service[method](method === 'sendToUser' ? 'user-1' : ['user-1'], { title: 'Hi' });
          const sentFids = messaging.__sentCalls.flatMap(m => m.fids || []).sort();
          const sentLegacy = messaging.__sentCalls.flatMap(m => m.tokens || []);
          const expectedLegacy = c.keep ? [legacy] : [];
          this.assert(
            JSON.stringify(sentFids) === JSON.stringify([fid, fid2].sort()) &&
            JSON.stringify(sentLegacy) === JSON.stringify(expectedLegacy) &&
            result.successCount === 2 + expectedLegacy.length,
            method + ': ' + c.name
          );
        }
      }
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // Payload builder — data coercion + APNs/Android specifics
  // ───────────────────────────────────────────────────────────────────
  async runPayloadBuilderTests() {
    this.log('Payload builder — data coercion + APNs/Android', 'section');
    const { service, messaging } = this.buildService();

    await service.sendToTokens(['tok-payload-test-12345'], {
      title: 'T',
      body: 'B',
      data: { count: 5, isAdmin: true, missing: null, name: 'Alice' },
      badge: 7,
      sound: 'default',
      apnsContentAvailable: true,
      android: { priority: 'high', channelId: 'reminders' }
    });

    const sent = messaging.__sentCalls[0];
    this.assert(sent.data.count === '5', 'data.count coerced to string "5"');
    this.assert(sent.data.isAdmin === 'true', 'data.isAdmin coerced to string "true"');
    this.assert(sent.data.missing === '', 'data.missing (null) coerced to empty string');
    this.assert(sent.data.name === 'Alice', 'data.name preserved');

    this.assert(sent.apns && sent.apns.payload && sent.apns.payload.aps, 'APNs aps section present');
    this.assert(sent.apns.payload.aps.badge === 7, 'APNs badge = 7');
    this.assert(sent.apns.payload.aps.sound === 'default', 'APNs sound = default');
    this.assert(sent.apns.payload.aps['content-available'] === 1, 'APNs content-available = 1 for silent push');

    this.assert(sent.android && sent.android.priority === 'high', 'Android priority = high');
    this.assert(
      sent.android.notification && sent.android.notification.channel_id === 'reminders',
      'Android channel_id = reminders'
    );
  }

  // ───────────────────────────────────────────────────────────────────
  // Not configured → all sends silently no-op
  // ───────────────────────────────────────────────────────────────────
  async runNotConfiguredTests() {
    this.log('Not configured → silent no-op (skipped: true)', 'section');

    const previousMockEnv = process.env.TEST_MOCK_PUSH;
    const previousJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    const previousPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    delete process.env.TEST_MOCK_PUSH;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;

    try {
      const model = buildFakeDeviceTokenModel({ 'user-1': ['tok-x-aaaaaaaa'] });
      const service = new PushNotificationService({
        deviceTokenModel: model,
        logger: buildSilentLogger()
      });

      this.assert(service.isConfigured() === false, 'Service reports isConfigured() === false');

      const r1 = await service.sendToTokens(['tok-x-aaaaaaaa'], { title: 't', body: 'b' });
      this.assert(r1.skipped === true, 'sendToTokens returns skipped: true when unconfigured');

      const r2 = await service.sendToUser('user-1', { title: 't', body: 'b' });
      this.assert(r2.skipped === true, 'sendToUser returns skipped: true when unconfigured');

      const r3 = await service.sendToUsers(['user-1'], { title: 't', body: 'b' });
      this.assert(r3.skipped === true, 'sendToUsers returns skipped: true when unconfigured');

      this.assert(model.__removedTokens.length === 0, 'No prune calls happen when unconfigured');
    } finally {
      if (previousMockEnv !== undefined) process.env.TEST_MOCK_PUSH = previousMockEnv;
      if (previousJson !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = previousJson;
      if (previousPath !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_PATH = previousPath;
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // Real firebase-admin initialization (no network). firebase-admin v14
  // removed the namespaced API, so this exercises the modular init path
  // with a throwaway service account generated for this test.
  // ───────────────────────────────────────────────────────────────────
  async runRealFirebaseInitTests() {
    this.log('Real firebase-admin initialization (modular API)', 'section');
    const crypto = require('crypto');
    const { getApps, deleteApp } = require('firebase-admin/app');
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' }
    });
    const fakeAccount = {
      type: 'service_account',
      project_id: 'helpful-push-init-test',
      private_key_id: 'test-key-id',
      private_key: privateKey,
      client_email: 'push-init-test@helpful-push-init-test.iam.gserviceaccount.com',
      client_id: '1',
      token_uri: 'https://oauth2.googleapis.com/token'
    };

    const previousMockEnv = process.env.TEST_MOCK_PUSH;
    const previousJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    const previousPath = process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    const appsBefore = getApps().length;
    delete process.env.TEST_MOCK_PUSH;
    delete process.env.FIREBASE_SERVICE_ACCOUNT_PATH;
    process.env.FIREBASE_SERVICE_ACCOUNT_JSON = JSON.stringify(fakeAccount);
    try {
      const first = new PushNotificationService({
        deviceTokenModel: buildFakeDeviceTokenModel(),
        logger: buildSilentLogger()
      });
      this.assert(first.isConfigured() === true, 'Real firebase-admin init succeeds with a service account');
      this.assert(first.isMockMode() === false, 'Real firebase-admin init is not mock mode');
      this.assert(
        typeof first._messaging?.sendEachForMulticast === 'function',
        'Messaging client from getMessaging() exposes sendEachForMulticast'
      );

      const second = new PushNotificationService({
        deviceTokenModel: buildFakeDeviceTokenModel(),
        logger: buildSilentLogger()
      });
      this.assert(
        second.isConfigured() === true && getApps().length === appsBefore + 1,
        'Second init reuses the default Firebase app instead of creating another'
      );
    } finally {
      for (const app of getApps().slice(appsBefore)) {
        await deleteApp(app);
      }
      if (previousMockEnv !== undefined) process.env.TEST_MOCK_PUSH = previousMockEnv;
      if (previousJson !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_JSON = previousJson;
      else delete process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
      if (previousPath !== undefined) process.env.FIREBASE_SERVICE_ACCOUNT_PATH = previousPath;
    }
  }

  // ───────────────────────────────────────────────────────────────────
  // Run all
  // ───────────────────────────────────────────────────────────────────
  async run() {
    this.log('Starting PushNotificationService Unit Test Suite', 'section');
    console.log('');

    await this.runConstructionTests();
    await this.runSendToTokensInputTests();
    await this.runSendToTokensHappyPathTests();
    await this.runSendToTokensInvalidCodesTests();
    await this.runSendToTokensChunkingTests();
    await this.runSendToTokensThrowTests();
    await this.runSendToUserTests();
    await this.runSendToUsersTests();
    await this.runFidTests();
    await this.runPayloadBuilderTests();
    await this.runNotConfiguredTests();
    await this.runRealFirebaseInitTests();

    this.printSummary();
    return this.testResults.failed === 0;
  }

  printSummary() {
    console.log('\n' + '='.repeat(60));
    this.log('PUSH NOTIFICATION SERVICE TEST SUMMARY', 'section');
    console.log(`Total:  ${this.testResults.total}`);
    console.log(`Passed: ${this.testResults.passed}`);
    console.log(`Failed: ${this.testResults.failed}`);
    console.log('='.repeat(60));
    if (this.testResults.failed === 0) {
      this.log('All PushNotificationService tests passed!', 'pass');
    } else {
      this.log('Some tests failed. See output above.', 'fail');
    }
  }
}

if (require.main === module) {
  const runner = new PushNotificationServiceTestRunner();
  runner.run()
    .then(success => process.exit(success ? 0 : 1))
    .catch(err => {
      console.error('Test runner failed:', err);
      process.exit(1);
    });
}

module.exports = PushNotificationServiceTestRunner;
