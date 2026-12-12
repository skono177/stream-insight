import assert from 'node:assert/strict';
import test from 'node:test';
import { App, Stack } from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { Code, Function as LambdaFunction, Runtime } from 'aws-cdk-lib/aws-lambda';
import { createCollectionWorkflow } from '../lib/collection-workflow';

type State = {
  Type: string;
  Next?: string;
  End?: boolean;
  Resource?: string;
  QueryLanguage?: string;
  Seconds?: number | string;
  Output?: string;
  Choices?: Array<{ Next: string; [key: string]: unknown }>;
  Default?: string;
  Retry?: Array<{ ErrorEquals: string[]; MaxAttempts?: number; IntervalSeconds?: number; BackoffRate?: number }>;
  Catch?: Array<{ ErrorEquals: string[]; Next: string }>;
  Parameters?: Record<string, unknown> | string;
  InputPath?: string;
  ResultPath?: string;
};

type Definition = { StartAt: string; QueryLanguage?: string; States: Record<string, State> };

let cached: { template: Template; definition: Definition } | undefined;

function renderJoin(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null) return String(value);
  const join = (value as { 'Fn::Join'?: [string, unknown[]] })['Fn::Join'];
  if (join) return join[1].map((part) => typeof part === 'string' ? part : 'TOKEN').join(join[0]);
  return 'TOKEN';
}

function resources(): { template: Template; definition: Definition } {
  if (cached) return cached;
  const app = new App();
  const stack = new Stack(app, 'collection-workflow-test', {
    env: { account: '123456789012', region: 'ap-northeast-1' },
  });
  const code = Code.fromInline('exports.handler = async () => ({})');
  const dataCollector = new LambdaFunction(stack, 'DataCollector', {
    runtime: Runtime.NODEJS_24_X, handler: 'index.handler', code,
  });
  const streamMetadata = new LambdaFunction(stack, 'StreamMetadata', {
    runtime: Runtime.NODEJS_24_X, handler: 'index.handler', code,
  });
  createCollectionWorkflow(stack, {
    resourceNamePrefix: 'stream-insight-dev',
    dataCollectorFunction: dataCollector,
    streamMetadataFunction: streamMetadata,
  });
  const template = Template.fromStack(stack);
  const machine = Object.values(template.findResources('AWS::StepFunctions::StateMachine'))[0];
  const definition = JSON.parse(renderJoin(machine.Properties.DefinitionString)) as Definition;
  cached = { template, definition };
  return cached;
}

test('creates a 24-hour Standard workflow with protected error-only logging', () => {
  const { template, definition } = resources();
  const machine = Object.values(template.findResources('AWS::StepFunctions::StateMachine'))[0];
  assert.equal(machine.Properties.StateMachineName, 'stream-insight-dev-collection-workflow');
  assert.equal(machine.Properties.StateMachineType, 'STANDARD');
  assert.equal(machine.Properties.DefinitionSubstitutions, undefined);
  assert.equal(definition.QueryLanguage, 'JSONPath');
  assert.equal(machine.Properties.LoggingConfiguration.Level, 'ERROR');
  assert.equal(machine.Properties.LoggingConfiguration.IncludeExecutionData, false);
  // Workflow全体のTimeoutSecondsはDefinitionのトップレベルへ出力される。
  assert.equal((definition as unknown as { TimeoutSeconds: number }).TimeoutSeconds, 86400);
  template.hasResourceProperties('AWS::Logs::LogGroup', {
    LogGroupName: '/aws/vendedlogs/states/stream-insight-dev-collection-workflow',
    RetentionInDays: 7,
  });
});

test('connects collection states in registration-before-send and send-before-checkpoint order', () => {
  const states = resources().definition.States;
  assert.equal(resources().definition.StartAt, 'InitializeCollectionWorkflow');
  assert.equal(states.InitializeCollectionWorkflow.Next, 'GetStreamMetadata');
  assert.equal(states.StartCollection.Next, 'CollectComments');
  assert.equal(states.CollectComments.Next, 'RegisterBatches');
  assert.equal(states.RegisterBatches.Next, 'SendRegisteredBatches');
  assert.equal(states.SendRegisteredBatches.Next, 'CommitCheckpoint');
  assert.equal(states.CommitCheckpoint.Next, 'CollectionEndChoice');
  assert.match(states.CommitCheckpoint.Output ?? '', /sendResult\.checkpoint/);
  assert.match(states.CommitCheckpoint.Output ?? '', /'collectResult': null/);
  assert.match(states.CommitCheckpoint.Output ?? '', /'registerResult': null/);
  assert.match(states.CommitCheckpoint.Output ?? '', /'sendResult': null/);
  assert.equal(states.StopCollectionCompleted.Next, 'CollectionOrchestrationSucceeded');
  assert.equal(states.StopCollectionFailed.Next, 'CollectionOrchestrationFailed');
  assert.match(states.PrepareCompletedStop.Output ?? '', /'collectionStatus': 'COMPLETED'/);
  assert.match(states.PrepareCompletedStop.Output ?? '', /'stopReason': 'STREAM_ENDED'/);
  assert.match(states.PrepareFailedStop.Output ?? '', /'collectionStatus': 'FAILED'/);
  assert.equal('FinalizeAnalysis' in states, false);
});

test('uses JSONata only for calculation states and clamps polling waits to at least one second', () => {
  const states = resources().definition.States;
  for (const name of ['InitializeCollectionWorkflow', 'CheckStartDeadline', 'PrepareCollectionStart',
    'CommitCheckpoint', 'ComputePollingWait', 'WaitForPolling', 'MarkCollectionFailed',
    'PrepareFinalization', 'PrepareFinalMetadataAttempt', 'MarkFinalMetadataUnavailable',
    'PrepareCompletedStop', 'PrepareFailedStop']) {
    assert.equal(states[name].QueryLanguage, 'JSONata', name);
  }
  assert.equal(states.GetStreamMetadata.QueryLanguage, undefined);
  assert.match(states.ComputePollingWait.Output ?? '', /\$max\(\[1, \$ceil\(/);
  assert.equal(states.WaitForPolling.Seconds, '{% $states.input.pollWaitSeconds %}');
  const waitSeconds = (milliseconds: number): number => Math.max(1, Math.ceil(milliseconds / 1000));
  assert.deepEqual([0, 1, 999, 1000, 1001].map(waitSeconds), [1, 1, 1, 1, 2]);
  assert.match(states.CheckStartDeadline.Choices?.[0].Condition as string, /streamStartDeadline/);
});

test('passes only Operation Contract fields to direct Lambda resources', () => {
  const states = resources().definition.States;
  const tasks = Object.entries(states).filter(([, state]) => state.Type === 'Task');
  assert.equal(tasks.length, 8);
  for (const [name, state] of tasks) {
    assert.equal(state.Resource, 'TOKEN', name);
    assert.doesNotMatch(JSON.stringify(state), /arn:aws:states:::lambda:invoke/);
    if (name.startsWith('StopCollection')) {
      assert.equal(state.Parameters, '$.stopInput');
    } else {
      assert.equal(typeof state.Parameters, 'object');
      assert.ok((state.Parameters as Record<string, unknown>).operation, name);
    }
  }
  assert.deepEqual(Object.keys(states.GetStreamMetadata.Parameters as Record<string, unknown>).sort(), ['operation', 'youtubeVideoId.$']);
  assert.deepEqual(Object.keys(states.RegisterBatches.Parameters as Record<string, unknown>).sort(),
    ['batches.$', 'collectionJobId.$', 'executionArn.$', 'observationStartedAt.$', 'operation', 'streamId.$']);
  assert.deepEqual(Object.keys(states.SendRegisteredBatches.Parameters as Record<string, unknown>).sort(),
    ['collectionJobId.$', 'operation', 'pendingPage.$', 'registeredBatchCount.$', 'streamId.$']);
});

test('retries only classified transient errors and preserves special outcome handling', () => {
  const states = resources().definition.States;
  const collectRetries = states.CollectComments.Retry ?? [];
  assert.deepEqual(collectRetries[0].ErrorEquals, [
    'Lambda.ClientExecutionTimeoutException', 'Lambda.ServiceException', 'Lambda.AWSLambdaException',
    'Lambda.SdkClientException', 'Lambda.TooManyRequestsException',
  ]);
  assert.equal(collectRetries[0].MaxAttempts, 6);
  assert.deepEqual(collectRetries[1].ErrorEquals,
    ['YOUTUBE_TRANSIENT', 'SSM_TRANSIENT', 'S3_TRANSIENT', 'SQS_TRANSIENT', 'TIME_BUDGET']);
  assert.equal(collectRetries[1].MaxAttempts, 3);
  assert.ok(states.SendRegisteredBatches.Retry?.[1].ErrorEquals.includes('SQS_SEND_OUTCOME_UNKNOWN'));
  assert.ok(states.RegisterBatches.Retry?.[1].ErrorEquals.includes('COMMIT_OUTCOME_UNKNOWN'));
  assert.equal(states.GetFinalStreamMetadata.Retry?.length, 1,
    '最終メタデータは明示カウンタを使い、アプリケーションRetryを重ねない');
  assert.deepEqual(states.CollectComments.Catch?.[0], {
    ErrorEquals: ['LIVE_CHAT_ENDED'], Next: 'PrepareFinalization', ResultPath: '$.caughtError',
  });
  assert.deepEqual(states.CollectComments.Catch?.[1].ErrorEquals, ['States.ALL']);
  assert.equal(states.PrepareFinalMetadataAttempt.Next, 'GetFinalStreamMetadata');
  assert.match(states.PrepareFinalMetadataAttempt.Output ?? '', /finalMetadataAttempt.*\+ 1/);
});

test('limits the execution role to two Lambda invokes and Step Functions log delivery', () => {
  const { template } = resources();
  const role = Object.entries(template.findResources('AWS::IAM::Role')).find(([, value]) =>
    value.Properties?.RoleName === 'stream-insight-dev-collection-workflow');
  assert.ok(role);
  const policies = Object.values(template.findResources('AWS::IAM::Policy')).filter((policy) =>
    policy.Properties?.Roles?.some((entry: unknown) => JSON.stringify(entry) === JSON.stringify({ Ref: role[0] })));
  assert.equal(policies.length, 1);
  const statements = policies[0].Properties.PolicyDocument.Statement as Array<{ Action: string | string[]; Resource: unknown }>;
  const actions = statements.flatMap((statement) => typeof statement.Action === 'string'
    ? [statement.Action] : statement.Action);
  assert.deepEqual(actions.filter((action) => action === 'lambda:InvokeFunction').length, 2);
  assert.equal(actions.some((action) => /s3|sqs|ssm|rds|secretsmanager/i.test(action)), false);
  assert.ok(actions.includes('logs:CreateLogDelivery'));
  assert.ok(actions.includes('logs:PutResourcePolicy'));
});

test('creates three alarms without notification actions', () => {
  const alarms = Object.values(resources().template.findResources('AWS::CloudWatch::Alarm'));
  assert.equal(alarms.length, 3);
  const metrics = alarms.map((item) => item.Properties.MetricName).sort();
  assert.deepEqual(metrics, ['ExecutionThrottled', 'ExecutionsFailed', 'ExecutionsTimedOut']);
  for (const item of alarms) {
    assert.equal(item.Properties.Threshold, 1);
    assert.equal(item.Properties.TreatMissingData, 'notBreaching');
    assert.equal('AlarmActions' in item.Properties, false);
    assert.equal('OKActions' in item.Properties, false);
  }
});

test('maximum expected PendingPage stays below the 256 KiB state limit', () => {
  const collectionJobId = '9223372036854775807';
  const batches = Array.from({ length: 500 }, (_, index) => {
    const hash = index.toString(16).padStart(64, '0');
    const batchId = `batch-v1-${hash}`;
    return {
      batchId,
      outboxObjectKey: `outbox/youtube/collection-jobs/${collectionJobId}/batches/${batchId}.json`,
      payloadSha256: hash,
    };
  });
  const state = {
    youtubeVideoId: 'v'.repeat(128),
    executionArn: `arn:aws:states:ap-northeast-1:123456789012:execution:workflow:${'e'.repeat(80)}`,
    collection: { streamId: collectionJobId, collectionJobId },
    checkpoint: { nextPageToken: 't'.repeat(1024), observationStartedAt: '2026-12-05T00:00:00.000000Z',
      pollingIntervalMillis: 1001, collectedCommentCount: '9223372036854775807' },
    collectResult: { pendingPage: { requestPageToken: 'r'.repeat(1024), responseNextPageToken: 'n'.repeat(1024),
      snapshotObjectKey: `outbox/youtube/collection-jobs/${collectionJobId}/pages/${'a'.repeat(64)}.json`,
      snapshotSha256: 'f'.repeat(64), observationStartedAt: '2026-12-05T00:00:00.000000Z',
      pollingIntervalMillis: 1001, offlineAt: null, collectedCommentCount: '9223372036854775807', batches } },
  };
  const bytes = Buffer.byteLength(JSON.stringify(state), 'utf8');
  assert.ok(bytes < 256 * 1024, `state was ${bytes} bytes`);
  assert.ok(bytes > 100 * 1024, `boundary fixture was unexpectedly small: ${bytes} bytes`);
});

test('documents the Standard execution-history limit for the collection loop', () => {
  // 3 Lambda Task×5 events + Pass/Choice/Pass/Wait各2 events = 約23 events/loop（Retryなし）。
  const estimatedEventsPerLoop = 23;
  const maximumLoops = Math.floor(25_000 / estimatedEventsPerLoop);
  assert.equal(maximumLoops, 1086);
  assert.ok(maximumLoops * 1 < 24 * 60 * 60,
    '1秒pollingでは24時間timeoutより先にhistory上限へ達する');
});
