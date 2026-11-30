import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { buildAdminServer } from '../../src/apps/admin.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { migrate } from '../../src/db/migrate.js';
import { hashPassword } from '../../src/modules/identity/crypto.js';
import type { BannerInput } from '../../src/modules/home-banners/model.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^\/huahuo_test_[a-z0-9_]+$/.test(new URL(migrationUrl).pathname)) {
  throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
}
const migrator = loadTestConfig('migrate', { ...process.env, DATABASE_URL: migrationUrl });
const root = poolFor(migrator);
const adminId = randomUUID(), userId = randomUUID();
const first = randomUUID(), second = randomUUID();
const origin = 'http://admin.test';
const listPath = '/api/v1/home/banners', adminPath = '/admin/api/v1/home-banners';
const card = { title: '写一段独白', img_url: 'https://cdn.example.com/dubai.jpg',
  type: 'scheme' as const, url: 'huahuoai://dubai?title=123&subtitle=456' };
const h5 = { title: '活动介绍', img_url: 'https://cdn.example.com/event.jpg', type: 'h5' as const, url: 'https://example.com/event' };
let api: Awaited<ReturnType<typeof buildApiServer>>, admin: Awaited<ReturnType<typeof buildAdminServer>>;
let headers: Record<string, string>, auth: Record<string, string>;

beforeAll(async () => {
  await migrate(migrator);
  const env = { ...process.env, ...testJwtEnv, LOG_LEVEL: 'silent', APP_TOKEN_SECRET: 'app-test-'.repeat(8),
    ADMIN_SESSION_SECRET: 'admin-test-'.repeat(8), APP_PUBLIC_BASE_URL: 'http://api.test', ADMIN_PUBLIC_BASE_URL: origin };
  api = await buildApiServer({ config: loadTestConfig('api-server', { ...env, DATABASE_URL: process.env.TEST_DATABASE_API_URL }) });
  admin = await buildAdminServer({ config: loadTestConfig('admin', { ...env, DATABASE_URL: process.env.TEST_DATABASE_ADMIN_URL }) });
  headers = fixtureScopeHeaders(await insertFixtureSession(root, await insertFixtureUser(root, userId)));
  const username = 'banner-' + adminId, password = 'isolated-banner-operator';
  await root.query("INSERT INTO admin_users(id,username,password_hash,role) VALUES($1,$2,$3,'operator')",
    [adminId, username, await hashPassword(password)]);
  const login = await admin.inject({ method: 'POST', url: '/admin/api/v1/login', headers: { origin }, payload: { username, password } });
  expect(login.statusCode).toBe(200);
  auth = { origin, cookie: String(login.headers['set-cookie']).split(';')[0]!, 'x-csrf-token': login.json().data.csrfToken };
}, 20_000);

afterAll(async () => {
  try {
    await Promise.all([api?.close(), admin?.close()]);
    await root.query('DELETE FROM home_banners WHERE id = ANY($1::uuid[])', [[first, second]]);
    await root.query('DELETE FROM admin_sessions WHERE admin_id=$1', [adminId]);
    await root.query('DELETE FROM admin_audit_events WHERE admin_id=$1', [adminId]);
    await root.query('DELETE FROM admin_users WHERE id=$1', [adminId]);
    await root.query('DELETE FROM user_sessions WHERE user_id=$1', [userId]);
    await root.query('DELETE FROM users WHERE id=$1', [userId]);
  } finally { await root.end(); }
});

const save = (id: string, input: BannerInput, guard = auth) =>
  admin.inject({ method: 'PUT', url: adminPath + '/' + id, headers: guard, payload: input });
async function published() {
  const response = await api.inject({ url: listPath, headers });
  expect(response.statusCode).toBe(200);
  expect(response.headers['cache-control']).toBe('no-store');
  return response.json().data.items;
}

it('shows only published fields in order across admin edits, image replacement and withdrawal', async () => {
  expect(await published()).toEqual([]);
  const draft = { ...card, revision: 0, enabled: false, sortOrder: 20 };
  expect((await save(first, draft)).json().data).toEqual({ ...draft, id: first, revision: 1 });
  expect(await published()).toEqual([]);
  expect((await save(second, { ...h5, revision: 0, enabled: true, sortOrder: 10 })).statusCode).toBe(200);
  expect((await save(first, { ...draft, enabled: true, revision: 1 })).statusCode).toBe(200);
  expect(await published()).toEqual([h5, card]);
  const changed = { ...card, img_url: 'https://cdn.example.com/new.jpg' };
  const edit = { ...changed, revision: 2, enabled: true, sortOrder: 5 };
  const concurrent = await Promise.all([save(first, edit), save(first, edit)]);
  expect(concurrent.map(result => result.statusCode).sort()).toEqual([200, 409]);
  expect(await published()).toEqual([changed, h5]);
  expect((await save(first, { ...edit, revision: 3, enabled: false })).statusCode).toBe(200);
  expect(await published()).toEqual([h5]);
  const list = await admin.inject({ url: adminPath, headers: auth });
  expect(list.json().data.items.map((row: { id: string }) => row.id)).toEqual([first, second]);
  expect((await root.query('SELECT count(*)::int AS n FROM admin_audit_events WHERE admin_id=$1', [adminId])
  ).rows[0].n).toBeGreaterThanOrEqual(5);
});

it('requires trusted App identity, a valid admin session and CSRF, and rejects invalid image and destination URLs', async () => {
  expect((await api.inject(listPath)).statusCode).toBe(401);
  expect((await api.inject({ url: listPath, headers: { ...headers, 'x-huahuo-session-id': randomUUID() } })).statusCode).toBe(401);
  expect((await api.inject(adminPath)).statusCode).toBe(404);
  expect((await admin.inject(adminPath)).statusCode).toBe(401);
  const input = { ...card, revision: 0, enabled: true, sortOrder: 0 };
  expect((await save(randomUUID(), input, { ...auth, 'x-csrf-token': '' })).statusCode).toBe(403);
  expect((await save(randomUUID(), input, { ...auth, origin: 'http://wrong.test' })).statusCode).toBe(403);
  for (const patch of [{ type: 'h5' as const }, { img_url: 'http://example.com/img' }, { url: h5.url },
    { url: 'huahuoai://dubai?x=1&x=2' }, { url: 'huahuoai://dubai?x=%' }, { type: 'h5' as const, url: 'https://' }]) {
    expect((await save(randomUUID(), { ...input, ...patch })).statusCode).toBe(400);
  }
});
