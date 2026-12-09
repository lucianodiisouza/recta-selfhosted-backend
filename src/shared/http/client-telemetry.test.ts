import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLIENT_SEEN_THROTTLE_MS,
  formatClientTag,
  mergeClientInfo,
  parseClientInfo,
  shouldRecordClientSeen,
  type ClientInfo,
} from './client-telemetry.js';

const none: ClientInfo = { platform: null, appVersion: null, appBuild: null };
const ios: ClientInfo = { platform: 'ios', appVersion: '1.0.0', appBuild: '7' };

test('parses the three headers', () => {
  assert.deepEqual(
    parseClientInfo({ 'x-client-platform': 'ios', 'x-app-version': '1.0.0', 'x-app-build': '7' }),
    ios
  );
});

test('missing headers parse as null', () => {
  assert.deepEqual(parseClientInfo({}), none);
});

test('platform is whitelisted, trimmed and case-insensitive', () => {
  assert.equal(parseClientInfo({ 'x-client-platform': ' Android ' }).platform, 'android');
  assert.equal(parseClientInfo({ 'x-client-platform': 'WEB' }).platform, 'web');
  assert.equal(parseClientInfo({ 'x-client-platform': 'mcp' }).platform, 'mcp');
  assert.equal(parseClientInfo({ 'x-client-platform': 'windows' }).platform, null);
  assert.equal(parseClientInfo({ 'x-client-platform': 'ios; drop table' }).platform, null);
  assert.equal(parseClientInfo({ 'x-client-platform': '' }).platform, null);
});

test('repeated headers use the first value', () => {
  assert.equal(parseClientInfo({ 'x-client-platform': ['android', 'ios'] }).platform, 'android');
  assert.equal(parseClientInfo({ 'x-app-version': ['2.1.0', 'x'] }).appVersion, '2.1.0');
});

test('accepts semver-like versions including pre-release and build metadata', () => {
  for (const v of ['1.0.0', '10.2', '1.2.3-beta.1', '2.0.0+45', '1.0.0_rc']) {
    assert.equal(parseClientInfo({ 'x-app-version': v }).appVersion, v);
  }
});

test('rejects garbage and over-long versions instead of truncating', () => {
  for (const v of ['v1.0.0', '1.0 0', '<script>', '1.0.0;rm', 'é1', '1'.repeat(33)]) {
    assert.equal(parseClientInfo({ 'x-app-version': v }).appVersion, null, v);
  }
  assert.equal(parseClientInfo({ 'x-app-version': '1'.repeat(32) }).appVersion, '1'.repeat(32));
});

test('build accepts short alphanumerics and rejects garbage/over-long', () => {
  assert.equal(parseClientInfo({ 'x-app-build': '20260924' }).appBuild, '20260924');
  assert.equal(parseClientInfo({ 'x-app-build': '1.0.7' }).appBuild, '1.0.7');
  assert.equal(parseClientInfo({ 'x-app-build': '7 ' }).appBuild, '7');
  assert.equal(parseClientInfo({ 'x-app-build': '-7' }).appBuild, null);
  assert.equal(parseClientInfo({ 'x-app-build': '7/8' }).appBuild, null);
  assert.equal(parseClientInfo({ 'x-app-build': '1'.repeat(17) }).appBuild, null);
});

test('records on first sight and when never seen', () => {
  const now = new Date('2026-09-24T12:00:00Z');
  assert.equal(shouldRecordClientSeen(undefined, ios, now), true);
  assert.equal(shouldRecordClientSeen({ ...ios, seenAt: null }, ios, now), true);
});

test('skips unchanged values within the throttle window', () => {
  const now = new Date('2026-09-24T12:00:00Z');
  const seenAt = new Date(now.getTime() - CLIENT_SEEN_THROTTLE_MS + 1);
  assert.equal(shouldRecordClientSeen({ ...ios, seenAt }, ios, now), false);
});

test('records again once the throttle window has elapsed', () => {
  const now = new Date('2026-09-24T12:00:00Z');
  const seenAt = new Date(now.getTime() - CLIENT_SEEN_THROTTLE_MS);
  assert.equal(shouldRecordClientSeen({ ...ios, seenAt }, ios, now), true);
});

test('records immediately when any reported value changes', () => {
  const now = new Date('2026-09-24T12:00:00Z');
  const prev = { ...ios, seenAt: new Date(now.getTime() - 1000) };
  assert.equal(shouldRecordClientSeen(prev, { ...ios, appBuild: '8' }, now), true);
  assert.equal(shouldRecordClientSeen(prev, { ...ios, appVersion: '1.0.1' }, now), true);
  assert.equal(shouldRecordClientSeen(prev, { ...ios, platform: 'android' }, now), true);
});

test('absent values are not a change (a header-less request does not force a write)', () => {
  const now = new Date('2026-09-24T12:00:00Z');
  const prev = { ...ios, seenAt: new Date(now.getTime() - 1000) };
  assert.equal(shouldRecordClientSeen(prev, none, now), false);
  assert.equal(shouldRecordClientSeen(prev, { ...none, platform: 'ios' }, now), false);
});

test('merge keeps known values when the request omits them', () => {
  assert.deepEqual(mergeClientInfo(ios, none), ios);
  assert.deepEqual(mergeClientInfo(ios, { ...none, appBuild: '9' }), { ...ios, appBuild: '9' });
  assert.deepEqual(mergeClientInfo(undefined, none), none);
});

test('log tag', () => {
  assert.equal(formatClientTag(ios), 'ios/1.0.0(7)');
  assert.equal(formatClientTag({ ...none, platform: 'web' }), 'web/?');
  assert.equal(formatClientTag(none), undefined);
});
