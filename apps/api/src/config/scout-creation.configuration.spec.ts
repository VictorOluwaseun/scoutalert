import { readScoutCreationPolicy } from './scout-creation.configuration.js';

describe('scout creation settings', () => {
  it('limits saved scouts by default, including outside the beta', () => {
    expect(readScoutCreationPolicy({}).allowMultipleScouts).toBe(false);
    expect(
      readScoutCreationPolicy({
        SCOUT_ALLOW_MULTIPLE_SCOUTS: 'false',
        SCOUT_BETA_ENABLED: 'true',
        SCOUT_BETA_ACTIVE_SCOUTS: '3',
      }),
    ).toMatchObject({
      allowMultipleScouts: false,
      beta: { activeScoutsPerAccount: 3 },
    });
  });

  it('keeps beta admission independent of the opt-in for multiple scouts', () => {
    const enabled = { SCOUT_ALLOW_MULTIPLE_SCOUTS: 'true' };
    expect(readScoutCreationPolicy(enabled)).toEqual({
      allowMultipleScouts: true,
      beta: undefined,
    });
    expect(
      readScoutCreationPolicy({ ...enabled, SCOUT_BETA_ENABLED: 'true' }),
    ).toMatchObject({
      allowMultipleScouts: true,
      beta: { activeScoutsPerAccount: 1 },
    });
  });

  it('rejects a misspelled setting at startup', () => {
    expect(() =>
      readScoutCreationPolicy({ SCOUT_ALLOW_MULTIPLE_SCOUTS: 'yes' }),
    ).toThrow('SCOUT_ALLOW_MULTIPLE_SCOUTS');
  });
});
