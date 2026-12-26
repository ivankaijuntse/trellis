/*
 * Local synth only (board #669, salvaged onto main in board #681): builds the CDK cloud assembly
 * without deploying and without AWS credentials, so deployment
 * blockers (schema authorization, identifiers, function bundling,
 * env/IAM wiring) surface before the owner runs ampx.
 *
 *   npm run synth        # writes cdk.out/
 *
 * The dummy account/region and backend-identifier context below
 * are the values ampx would inject for a sandbox; nothing here
 * calls AWS. Do not deploy from this assembly.
 */
process.env.CDK_CONTEXT_JSON = JSON.stringify({
  'amplify-backend-namespace': 'trellis',
  'amplify-backend-name': 'synth',
  'amplify-backend-type': 'sandbox',
});
process.env.CDK_DEFAULT_ACCOUNT =
  process.env.CDK_DEFAULT_ACCOUNT || '123456789012';
process.env.CDK_DEFAULT_REGION =
  process.env.CDK_DEFAULT_REGION || 'us-east-2';
process.env.CDK_OUTDIR = process.env.CDK_OUTDIR || 'cdk.out';

async function main(): Promise<void> {
  const { backend } = await import('./backend.js');
  const app = backend.stack.node.root as import('aws-cdk-lib').App;
  const assembly = app.synth();
  console.log(
    'synth ok: ' +
      assembly.stacks.map((stack) => stack.stackName).join(', ')
  );
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
