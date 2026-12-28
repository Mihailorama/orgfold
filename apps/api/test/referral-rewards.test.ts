import { expect, it } from 'vitest';
import { dispatch, rewards, ruleById } from '../src/billing/rewards.ts';

it('both referral rules dispatch locally without a provider or subscription', () => {
  expect(rewards.referral?.couponId).toBeUndefined();
  for (const id of ['referral-welcome', 'referral']) {
    const rule = ruleById(id)!;
    expect(dispatch(rule, null, null)).toMatchObject({
      via: 'entitlement',
      reward: { kind: 'entitlement', key: 'projects' },
    });
  }
});
