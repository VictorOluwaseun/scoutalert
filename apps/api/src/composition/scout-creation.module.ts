import { Module } from '@nestjs/common';
import { PostgresScoutUsageRepository } from '@repo/adapters/onboarding';
import {
  ReadScoutCreationLimit,
  ScoutUsageRepository,
  type ScoutCreationPolicy,
} from '@repo/core/onboarding';
import {
  readScoutCreationPolicy,
  SCOUT_CREATION_POLICY,
} from '../config/scout-creation.configuration.js';
import {
  POSTGRES_CLIENT,
  StorageModule,
  type PostgresClient,
} from './storage.module.js';

/** Shares the deployment policy across activation, dashboard and signed-in onboarding. */
@Module({
  imports: [StorageModule],
  providers: [
    { provide: SCOUT_CREATION_POLICY, useFactory: readScoutCreationPolicy },
    {
      provide: ScoutUsageRepository,
      inject: [POSTGRES_CLIENT],
      useFactory: (db: PostgresClient) => new PostgresScoutUsageRepository(db),
    },
    {
      provide: ReadScoutCreationLimit,
      inject: [ScoutUsageRepository, SCOUT_CREATION_POLICY],
      useFactory: (usage: ScoutUsageRepository, policy: ScoutCreationPolicy) =>
        new ReadScoutCreationLimit(usage, policy),
    },
  ],
  exports: [SCOUT_CREATION_POLICY, ReadScoutCreationLimit],
})
export class ScoutCreationModule {}
