# Trellis

A pocket garden in one HTML file. Water the vine to grow six blooms, then start again. Open `public/index.html` directly in a browser. No packages or build step are required.

## Preview

The AWS Agent Toolkit's `aws-amplify` skill guided the static layout and Amplify Gen 3 deployment. Only `public/` is uploaded. From the repository root with the intended AWS profile active in `us-east-2`, run

```sh
aws amplifygen3 deploy -e preview --prebuilt public
```

This is a manual preview deployment. No Git-based deployment workflow is configured.
