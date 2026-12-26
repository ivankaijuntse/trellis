import { defineAuth } from '@aws-amplify/backend';

/*
 * Cognito user pool, email sign-in + email verification only.
 * No SMS (bills per message), no social providers for the
 * hackathon, no advanced security features (paid add-on) — see the
 * free-tier avoid list in amplify/README.md. 'Admins' is a
 * placeholder group for P2 garden takedown; nothing grants it yet.
 */
export const auth = defineAuth({
  loginWith: {
    email: true,
  },
  groups: ['Admins'],
});
