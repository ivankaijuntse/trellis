# Hackathon submission checklist

Internal prep list for the Amplify hackathon entry (board #795).
Checklist only — the article and video are separate deliverables,
not drafted here. Target: submit by **2027-01-14**, ahead of the
**2027-01-15 23:59 PT** deadline, so a failed upload or a broken
live link still leaves a day to fix it.

## Required pieces

- [ ] Live public app URL, reachable signed-out (no login wall on
      first load; local-only mode must not be what judges see).
- [ ] Public repository with an OSI licence file (Apache-2.0
      `LICENSE` is already in the repo root — confirm it is the
      licence we intend to submit under, see owner decisions).
- [ ] README that stands alone for a first-time reader: what the
      app is, how to run it locally, how the Amplify backend is
      wired, and which parts are original work for this entry.
- [ ] Demo video, under 3 minutes: problem, live walkthrough of
      the core loop (create notes, branch them, sync/collaborate,
      publish/browse a garden), and the Amplify pieces used.
      Record against the final deployed build, not a local copy.
- [ ] Written article, ~500 words: what was built, the sync /
      op-log design, what Amplify provided, and honest limits.
- [ ] Proof bundle (owner-local, via Codex): screenshots or
      recordings showing the Amplify skill was installed and used
      during development, plus whatever usage evidence the rules
      ask for. Keep originals owner-side; submit copies only.
- [ ] Submission form fields filled from the final values above
      (live URL, repo URL, video URL, article URL) — no placeholder
      links, no preview/sandbox URLs.

## Owner decisions (needed before submitting)

- [ ] Category / tag selection for the entry.
- [ ] Admins list: who is named as an admin/owner on the
      submission and on the deployed app.
- [ ] Takedown / contact email shown for the public gardens
      surface (must be an inbox someone actually monitors).
- [ ] Licence wording: confirm Apache-2.0 as-is, and that the
      README's licence statement matches the `LICENSE` file.
- [ ] Which account owns the final deployment and its billing,
      and the budget alert threshold for the judging window.

## Pre-submit cleanup

- [ ] Delete sandbox / preview environments and any test data
      that should not be public; keep only the final environment.
- [ ] Budget check: screenshot current AWS spend and confirm
      alerts are on before judges arrive.
- [ ] Final clean deploy from `main` (no uncommitted changes, no
      hand-edited deployed files); note the deployed commit SHA.
- [ ] Signed-out smoke test of the live URL in a fresh browser
      profile: first load, create/edit a note, sign in, sync,
      publish and browse a garden, report flow, sign out.
- [ ] Second-device / second-account check: an invited
      collaborator can join, edit, and see convergence live.
- [ ] Confirm no secrets in the repo or deployed bundle (no real
      `amplify_outputs.json` committed, no keys in history).
- [ ] Re-run `node tests/run-all.cjs` on the exact commit being
      submitted and record the suite count.
- [ ] Freeze: after submitting, no redeploys or repo rewrites
      during judging except emergency fixes, logged here.

## Gaps to close before the checklist can complete

- Collab (members/invites/presence/live apply) is still landing
  (board #793 backend, #794 frontend); the video and article
  should only claim what the final build demonstrably does.
- Convergence is covered locally by
  `tests/collab-convergence.test.cjs`; a live two-account
  convergence check against the deployed backend is still owed.
