import type pg from 'pg';
import { DomainError } from '../identity/store.js';

export const RECORDER_SOURCE_KIND = 'recorder_card';

export interface RecordingUpload {
  bindingId: string;
  recordingKey: string;
  durationMs?: number;
}

function isDurationMs(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function assertRecordingDuration(value: unknown): void {
  if (value !== undefined && !isDurationMs(value)) throw new DomainError(400, 'RECORDING_DURATION_INVALID');
}

export function assertRecordingKey(key: string): void {
  // Keep the hardware identifier opaque: no trimming, normalization or truncation.
  if (!key.trim() || Buffer.from(key).toString('utf8') !== key || key.includes('\0') || Buffer.byteLength(key) > 256) {
    throw new DomainError(400, 'RECORDING_KEY_INVALID');
  }
}

export function recorderDevicePrefix(deviceId: string): string {
  return Buffer.from(deviceId).toString('base64url');
}

export function recordingSourceId(deviceId: string, recordingKey: string): string {
  assertRecordingKey(recordingKey);
  return recorderDevicePrefix(deviceId) + '.' + Buffer.from(recordingKey).toString('base64url');
}

export async function recordingArchiveStatus(tx: pg.PoolClient, userId: string, sourceId: string, recordingKey: string) {
  const { rows: [asset] } = await tx.query<{ content_asset_id: string; state: string; resource_id: string | null }>(`
    SELECT a.content_asset_id, a.state, ref.resource_id FROM content_assets a
    LEFT JOIN content_asset_resource_refs ref ON ref.content_asset_id=a.content_asset_id AND ref.usage='original'
    WHERE a.user_id=$1 AND a.source_kind='recorder_card' AND a.source_id=$2
    ORDER BY ref.ref_order LIMIT 1`, [userId, sourceId]);
  if (!asset) return {recordingKey, status: 'not_synced' as const, contentAssetId: null, resourceId: null};
  if (asset.state === 'deleted') return {recordingKey, status: 'deleted' as const, contentAssetId: asset.content_asset_id, resourceId: null};
  return {recordingKey, status: 'synced' as const, contentAssetId: asset.content_asset_id, resourceId: asset.resource_id};
}

export async function listArchivedRecordings(tx: pg.PoolClient, userId: string, deviceId: string) {
  const { rows } = await tx.query<{ encoded_key: string; state: 'active' | 'deleted'; duration_ms: unknown }>(`
    SELECT split_part(a.source_id, '.', 2) AS encoded_key, a.state, (
      SELECT r.meta->'durationMs'
      FROM content_asset_resource_refs ref
      JOIN resources r ON r.resource_id = ref.resource_id AND r.user_id = a.user_id
      WHERE ref.content_asset_id = a.content_asset_id AND ref.usage = 'original'
      ORDER BY ref.ref_order LIMIT 1
    ) AS duration_ms
    FROM content_assets a
    WHERE a.user_id = $1 AND a.source_kind = 'recorder_card' AND split_part(a.source_id, '.', 1) = $2`,
    [userId, recorderDevicePrefix(deviceId)]);
  return rows.map(row => ({
    recordingKey: Buffer.from(row.encoded_key, 'base64url').toString('utf8'),
    status: row.state === 'deleted' ? 'deleted' as const : 'synced' as const,
    durationMs: isDurationMs(row.duration_ms) ? row.duration_ms : null,
  }));
}
