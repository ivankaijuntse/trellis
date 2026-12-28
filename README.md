# Trellis

A notes garden: spaces of notes joined by branch links, local-first
in the browser (IndexedDB), with opt-in sync to an Amplify Gen 2
backend (Cognito sign-in, AppSync op log). Open `public/index.html`
in a browser — no packages or build step. Without backend config it
runs in a clearly labelled local-only mode and edits queue in the
offline outbox.

## Live sync / preview deployment

Only `public/` is uploaded. The frontend loads its backend config
at runtime from `./amplify_outputs.json` beside `index.html`, so
the deploy-generated file must be placed at
`public/amplify_outputs.json` in the uploaded tree (it is
gitignored; never commit real or invented outputs). With it
present, the shell offers sign-in and syncs via `appendOps` /
`opsSince`; without it, it stays local-only.

From the repository root with the intended AWS profile active in
`us-east-2`, after placing the outputs file:

```sh
aws amplifygen3 deploy -e preview --prebuilt public
```

This is a manual preview deployment. No Git-based deployment
workflow is configured. See `NOTES.md` (auth/live-backend wiring)
and `amplify/README.md` (backend) for the contracts and the
owner deploy handoff.

## Tests

```sh
node tests/run-all.cjs
```

## Public gardens

Below the app shell, the public gardens section
(`public/js/gardens.js`) offers signed-out browse/search,
read-only garden pages, publish/unpublish (including a
"My gardens" owner view listing hidden gardens), plant-a-copy,
reporting and admin hide/restore. With a deployed
`amplify_outputs.json` it talks to the live gardens backend
(guest browse/search/report via identity-pool signing,
publish/admin with your signed-in session); without one it
runs against a clearly labelled local demo stub and nothing
leaves the device. See `NOTES.md` (boards #720/#721/#722) for
the backend, UI and snapshot contracts.

## Collaboration

The Collaborators panel (`public/js/collab.js`) offers
invite/member management, presence cursors and selection,
live remote edits with attribution, and a read-only viewer
role for shared spaces. It talks to the collab backend
operations when a deployed `amplify_outputs.json` provides
them; until that backend is deployed it runs against a
clearly labelled local demo stub and invite links only work
on the same device. See `NOTES.md` (board #794) for the
contract.
