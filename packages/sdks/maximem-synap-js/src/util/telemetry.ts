import { getEnv } from './env.js';

/**
 * Whether usage telemetry is on. Matches Python's `SDKConfig.telemetry`:
 * on by default, and `SYNAP_TELEMETRY` wins over the option in either
 * direction. Read at use time, so a test or process can flip the env var.
 */
export function telemetryEnabled(configured?: boolean): boolean {
  const raw = (getEnv('SYNAP_TELEMETRY') ?? '').trim().toLowerCase();
  if (['0', 'false', 'no', 'off'].includes(raw)) return false;
  if (['1', 'true', 'yes', 'on'].includes(raw)) return true;
  return configured ?? true;
}
