import { defineAuth } from '@aws-amplify/backend';

/*
 * Cognito user pool, email sign-in + email verification only.
 * No SMS (bills per message), no social providers for the
 * hackathon, no advanced security features (paid add-on) — see the
 * free-tier avoid list in amplify/README.md. 'Admins' gates the
 * P2 garden moderation operations (board #720); the owner adds
 * their own account to the group at deploy time — membership is
 * never granted from the client.
 */
export const auth = defineAuth({
  loginWith: {
    email: true,
  },
  groups: ['Admins'],
});
