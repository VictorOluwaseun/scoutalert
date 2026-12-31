import { readBetaConfiguration } from '@repo/adapters/onboarding';
import type { ScoutCreationPolicy } from '@repo/core/onboarding';
import { z } from 'zod';

export const SCOUT_CREATION_POLICY = Symbol('SCOUT_CREATION_POLICY');

/** Multiple saved scouts require explicit opt-in, independently of beta admission and pacing. */
export function readScoutCreationPolicy(
  environment: Record<string, string | undefined> = process.env,
): ScoutCreationPolicy {
  const setting = z
    .enum(['true', 'false'])
    .default('false')
    .safeParse(environment.SCOUT_ALLOW_MULTIPLE_SCOUTS);
  if (!setting.success) {
    throw new Error('SCOUT_ALLOW_MULTIPLE_SCOUTS must be true or false.');
  }

  const beta = readBetaConfiguration(environment);
  return {
    allowMultipleScouts: setting.data === 'true',
    beta: beta.enabled ? beta.policy : undefined,
  };
}
