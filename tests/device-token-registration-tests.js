/**
 * Database tests for device_tokens.last_registered_at.
 * Uses a temporary, separate database so migration tests do not alter the
 * live test server's tables. No real push notifications are sent.
 */
const assert = require('assert');
const crypto = require('crypto');
const DeviceToken = require('../models/DeviceToken');
const PushNotificationService = require('../services/PushNotificationService');

const OLD = '2026-01-01 12:00:00';
const FIRST = '2026-01-02 12:00:00';
const MIDDLE = '2026-01-03 12:00:00';
const LATER = '2026-01-04 12:00:00';

async function runRegistrationTimestampTests(runner, pool) {
  runner.log('Registration timestamps and migration', 'section');
  const dbName = 'device_token_test_' + crypto.randomBytes(6).toString('hex');
  let conn = null;
  let originalDb = null;
  let created = false;

  const silence = async (fn) => {
    const original = console.log;
    console.log = () => {};
    try {
      return await fn();
    } finally {
      console.log = original;
    }
  };
  const check = async (name, fn) => {
    try {
      await fn();
      runner.assert(true, name);
    } catch (err) {
      runner.assert(false, name, err.message);
    }
  };

  try {
    conn = await pool.getConnection();
    const [dbRows] = await conn.query('SELECT DATABASE() AS name');
    originalDb = dbRows[0].name;
    await conn.query(`CREATE DATABASE \`${dbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    created = true;
    await conn.query(`USE \`${dbName}\``);
    await conn.query('CREATE TABLE users (id VARCHAR(50) PRIMARY KEY) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci');
    await conn.query("INSERT INTO users (id) VALUES ('u1'), ('u2')");

    const statements = [];
    const model = new DeviceToken({
      execute: (sql, params) => {
        statements.push(sql);
        return conn.execute(sql, params);
      }
    });
    const init = () => silence(() => model.initDatabase());
    const sql = async (text, params = []) => (await conn.execute(text, params))[0];
    const row = async (token) => {
      const rows = await sql(
        `SELECT CAST(created_at AS CHAR) AS created_at,
                CAST(updated_at AS CHAR) AS updated_at,
                CAST(last_used_at AS CHAR) AS last_used_at,
                CAST(last_registered_at AS CHAR) AS last_registered_at
         FROM device_tokens WHERE device_token = ?`, [token]);
      return rows[0];
    };
    const setTimes = (token, time) => sql(
      'UPDATE device_tokens SET created_at = ?, updated_at = ?, last_used_at = ?, last_registered_at = ? WHERE device_token = ?',
      [time, time, time, time, token]
    );
    const legacyA = 'legacy-device-a-0001';
    const legacyB = 'legacy-device-b-0002';
    const fidA = 'installation-id-a-0001';
    const fidB = 'installation-id-b-0002';

    let calls = [];
    let duringSend = null;
    const quiet = { log() {}, warn() {}, error() {} };
    const messaging = {
      sendEachForMulticast: async (message) => {
        calls.push({ tokens: [...(message.tokens || [])], fids: [...(message.fids || [])] });
        if (duringSend) {
          const hook = duringSend;
          duringSend = null;
          await hook();
        }
        const targets = [...(message.tokens || []), ...(message.fids || [])];
        return {
          successCount: targets.length,
          failureCount: 0,
          responses: targets.map(() => ({ success: true, messageId: 'test' }))
        };
      }
    };
    const service = new PushNotificationService({ deviceTokenModel: model, messagingClient: messaging, logger: quiet });
    const send = async (method, userIds = ['u1']) => {
      calls = [];
      if (method === 'sendToUser') await service.sendToUser(userIds[0], { title: 'Test' });
      else await service.sendToUsers(userIds, { title: 'Test' });
      return {
        tokens: calls.flatMap(c => c.tokens).sort(),
        fids: calls.flatMap(c => c.fids).sort()
      };
    };
    const expect = async (method, tokens, fids, userIds) => {
      assert.deepStrictEqual(await send(method, userIds), { tokens: [...tokens].sort(), fids: [...fids].sort() });
    };

    await check('Migration adds last_registered_at and backfills existing rows', async () => {
      await init();
      await model.registerDeviceToken('u1', legacyA, 'ios');
      await model.registerDeviceToken('u1', legacyB, 'ios');
      await model.registerDeviceToken('u1', fidA, 'ios', true);
      await sql('ALTER TABLE device_tokens DROP COLUMN last_registered_at');
      await sql('UPDATE device_tokens SET created_at = ?, updated_at = ?, last_used_at = ?', [OLD, OLD, OLD]);
      await sql('UPDATE device_tokens SET last_used_at = NULL, updated_at = ? WHERE device_token = ?', [OLD, legacyB]);

      await init();
      const columns = await sql(
        `SELECT DATA_TYPE AS type, IS_NULLABLE AS nullable
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'device_tokens'
           AND COLUMN_NAME = 'last_registered_at'`
      );
      assert.strictEqual(columns.length, 1);
      assert.strictEqual(String(columns[0].type).toLowerCase(), 'datetime');
      assert.strictEqual(columns[0].nullable, 'YES');
      assert.deepStrictEqual(await row(legacyA), { created_at: OLD, updated_at: OLD, last_used_at: OLD, last_registered_at: OLD });
      assert.strictEqual((await row(fidA)).last_registered_at, OLD);
      assert.strictEqual((await row(legacyB)).last_registered_at, null);
    });

    await check('Migration is idempotent and completes an interrupted backfill', async () => {
      await sql('UPDATE device_tokens SET last_registered_at = ? WHERE device_token = ?', [FIRST, legacyA]);
      await sql('UPDATE device_tokens SET last_registered_at = NULL, last_used_at = NULL WHERE device_token = ?', [legacyB]);
      await sql('UPDATE device_tokens SET last_registered_at = NULL WHERE device_token = ?', [fidA]);
      statements.length = 0;
      await init();
      await init();
      assert.strictEqual(statements.filter(s => /ALTER TABLE device_tokens ADD COLUMN last_registered_at/.test(s)).length, 0);
      assert.strictEqual((await row(legacyA)).last_registered_at, FIRST);
      assert.strictEqual((await row(fidA)).last_registered_at, OLD);
      assert.strictEqual((await row(legacyB)).last_registered_at, null);
    });

    await check('Fresh database creates last_registered_at column', async () => {
      await conn.query('DROP TABLE device_tokens');
      await init();
      const columns = await sql(
        `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'device_tokens'
           AND COLUMN_NAME = 'last_registered_at'`
      );
      assert.strictEqual(columns.length, 1);
    });

    const isRecent = async (token) => {
      const rows = await sql(
        `SELECT last_registered_at IS NOT NULL
                AND last_registered_at >= DATE_SUB(NOW(), INTERVAL 1 MINUTE) AS recent
         FROM device_tokens WHERE device_token = ?`, [token]);
      return Number(rows[0].recent) === 1;
    };

    for (const method of ['sendToUser', 'sendToUsers']) {
      const reset = () => conn.query('DELETE FROM device_tokens');

      await check(method + ': registration and re-registration set last_registered_at; sends do not', async () => {
        await reset();
        await model.registerDeviceToken('u1', legacyA, 'ios');
        await model.registerDeviceToken('u1', fidA, 'android', true);
        assert(await isRecent(legacyA));
        assert(await isRecent(fidA));

        await setTimes(legacyA, OLD);
        await setTimes(fidA, OLD);
        await expect(method, [legacyA], [fidA]);
        for (const token of [legacyA, fidA]) {
          const r = await row(token);
          assert.strictEqual(r.last_registered_at, OLD);
          assert.notStrictEqual(r.last_used_at, OLD);
        }

        await model.registerDeviceToken('u1', legacyA, 'ios');
        await model.registerDeviceToken('u1', fidA, 'android', true);
        assert(await isRecent(legacyA));
        assert(await isRecent(fidA));
        assert.strictEqual((await row(fidA)).created_at, OLD);
      });

      await check(method + ': both token queries select last_registered_at', async () => {
        const single = await model.getUserDeviceTokensWithStrings('u1');
        const bulk = await model.getDeviceTokensForUsers(['u1', 'u2']);
        for (const rows of [single, bulk]) {
          assert.strictEqual(rows.length, 2);
          for (const r of rows) assert(r.last_registered_at instanceof Date);
        }
      });

      await check(method + ': in-flight send during upgrade leaves legacy token suppressed', async () => {
        await reset();
        await model.registerDeviceToken('u1', legacyA, 'ios');
        await setTimes(legacyA, OLD);
        duringSend = async () => {
          await model.registerDeviceToken('u1', fidA, 'ios', true);
        };
        await expect(method, [legacyA], []);
        const after = await row(legacyA);
        assert.strictEqual(after.last_registered_at, OLD);
        assert.notStrictEqual(after.last_used_at, OLD);
        await expect(method, [], [fidA]);
        await expect(method, [], [fidA]);
        assert.strictEqual((await row(legacyA)).last_registered_at, OLD);
      });

      await check(method + ': second device upgrading later suppresses its legacy token', async () => {
        await reset();
        await model.registerDeviceToken('u1', legacyA, 'ios');
        await model.registerDeviceToken('u1', legacyB, 'ios');
        await setTimes(legacyA, OLD);
        await setTimes(legacyB, OLD);
        await model.registerDeviceToken('u1', fidA, 'ios', true);
        await setTimes(fidA, FIRST);
        await model.registerDeviceToken('u1', legacyB, 'ios');
        await setTimes(legacyB, MIDDLE);
        await expect(method, [legacyB], [fidA]);

        await model.registerDeviceToken('u1', fidB, 'ios', true);
        await setTimes(fidB, LATER);
        await expect(method, [], [fidA, fidB]);
        await expect(method, [], [fidA, fidB]);
      });

      await check(method + ': second old-app device receives pushes after re-registering', async () => {
        await reset();
        await model.registerDeviceToken('u1', legacyA, 'ios');
        await model.registerDeviceToken('u1', legacyB, 'ios');
        await model.registerDeviceToken('u2', 'legacy-other-user-0003', 'ios');
        await setTimes(legacyA, OLD);
        await setTimes(legacyB, OLD);
        await model.registerDeviceToken('u1', fidA, 'ios', true);
        await setTimes(fidA, FIRST);
        await expect(method, [], [fidA]);

        await model.registerDeviceToken('u1', legacyB, 'ios');
        await expect(method, [legacyB], [fidA]);
        // Periodic re-registration of an existing FID does not suppress the other device.
        await model.registerDeviceToken('u1', fidA, 'ios', true);
        await expect(method, [legacyB], [fidA]);

        if (method === 'sendToUsers') {
          await expect(method, [legacyB, 'legacy-other-user-0003'], [fidA], ['u1', 'u2']);
        } else {
          await expect(method, ['legacy-other-user-0003'], [], ['u2']);
        }
      });

      await check(method + ': legacy token registered in the same second as FID is kept', async () => {
        await reset();
        await model.registerDeviceToken('u1', legacyA, 'ios');
        await model.registerDeviceToken('u1', fidA, 'ios', true);
        await setTimes(legacyA, FIRST);
        await setTimes(fidA, FIRST);
        await expect(method, [legacyA], [fidA]);
      });

      await check(method + ': missing registration or FID creation date keeps legacy token', async () => {
        await reset();
        await model.registerDeviceToken('u1', legacyA, 'ios');
        await model.registerDeviceToken('u1', fidA, 'ios', true);
        await setTimes(legacyA, OLD);
        await setTimes(fidA, FIRST);
        await sql('UPDATE device_tokens SET last_registered_at = NULL WHERE device_token = ?', [legacyA]);
        await expect(method, [legacyA], [fidA]);

        await setTimes(legacyA, OLD);
        await sql('UPDATE device_tokens SET created_at = NULL WHERE device_token = ?', [fidA]);
        await expect(method, [legacyA], [fidA]);
      });
    }

    await check('Retention cleanup still uses last_used_at', async () => {
      await conn.query('DELETE FROM device_tokens');
      await model.registerDeviceToken('u1', legacyA, 'ios');
      await model.registerDeviceToken('u1', legacyB, 'ios');
      await setTimes(legacyA, OLD);
      await setTimes(legacyB, OLD);
      await model.markDeviceTokensUsed([legacyA]);
      await model.cleanupOldTokens(180);
      assert(await row(legacyA));
      assert.strictEqual(await row(legacyB), undefined);
    });
  } catch (err) {
    runner.assert(false, 'Registration timestamp database tests', err.message);
  } finally {
    if (conn) {
      try {
        if (originalDb) await conn.query('USE `' + originalDb.replace(/`/g, '``') + '`');
        if (created) await conn.query(`DROP DATABASE \`${dbName}\``);
        conn.release();
      } catch (err) {
        conn.destroy();
        runner.assert(false, 'Clean up registration timestamp test database', err.message);
      }
    }
  }
}

module.exports = { runRegistrationTimestampTests };
