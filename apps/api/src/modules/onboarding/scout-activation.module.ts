import { Module } from '@nestjs/common';
import {
  PostgresActivatedScoutRepository,
  PostgresScoutActivationUnitOfWork,
  NodeScoutActivationIdentity,
} from '@repo/adapters/onboarding';
import {
  ActivatedScoutRepository,
  ActivateScout,
  ReviewSearchDraft,
  ScoutActivationIdentity,
  ScoutActivationUnitOfWork,
  type ScoutCreationPolicy,
} from '@repo/core/onboarding';
import { ScoutCreationModule } from '../../composition/scout-creation.module.js';
import { SCOUT_CREATION_POLICY } from '../../config/scout-creation.configuration.js';
import { SecurityModule } from '../../composition/security.module.js';
import {
  StorageModule,
  POSTGRES_CLIENT,
  type PostgresClient,
} from '../../composition/storage.module.js';
import { IdentityModule } from '../identity/identity.module.js';
import { ScoutActivationController } from './scout-activation.controller.js';

/** Binds transactional activation without making stateless search review depend on storage. */
@Module({
  imports: [SecurityModule, StorageModule, IdentityModule, ScoutCreationModule],
  controllers: [ScoutActivationController],
  providers: [
    ReviewSearchDraft,
    { provide: ScoutActivationIdentity, useClass: NodeScoutActivationIdentity },
    {
      provide: ScoutActivationUnitOfWork,
      inject: [POSTGRES_CLIENT],
      useFactory: (db: PostgresClient) =>
        new PostgresScoutActivationUnitOfWork(db),
    },
    {
      provide: ActivatedScoutRepository,
      inject: [POSTGRES_CLIENT],
      useFactory: (db: PostgresClient) =>
        new PostgresActivatedScoutRepository(db),
    },
    {
      provide: ActivateScout,
      inject: [
        ReviewSearchDraft,
        ScoutActivationUnitOfWork,
        ScoutActivationIdentity,
        SCOUT_CREATION_POLICY,
      ],
      useFactory: (
        review: ReviewSearchDraft,
        uow: ScoutActivationUnitOfWork,
        identity: ScoutActivationIdentity,
        policy: ScoutCreationPolicy,
      ) => new ActivateScout(review, uow, identity, () => new Date(), policy),
    },
  ],
})
export class ScoutActivationModule {}
