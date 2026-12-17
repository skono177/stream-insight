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
  Error?: string;
  Cause?: string;
};

type Definition = { StartAt: string; QueryLanguage?: string; States: Record<string, State> };

let cached: { template: Template; definition: Definition } | undefined;

function renderJoin(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value !== 'object' || value === null) return String(value);
  const join = (value as { 'Fn::Join'?: [string, unknown[]] })['Fn::Join'];
  if (join) return join[1].map((part) => {
    if (typeof part === 'string') return part;
    const getAtt = (part as { 'Fn::GetAtt'?: [string, string] })['Fn::GetAtt'];
    return getAtt ? `GETATT:${getAtt[0]}` : 'TOKEN';
  }).join(join[0]);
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
    functionName: 'test-data-collector', runtime: Runtime.NODEJS_24_X, handler: 'index.handler', code,
  });
  const streamMetadata = new LambdaFunction(stack, 'StreamMetadata', {
    functionName: 'test-stream-metadata', runtime: Runtime.NODEJS_24_X, handler: 'index.handler', code,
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

test('connects every synthesized state and limits cycles to four bounded workflow loops', () => {
  const definition = resources().definition;
  const outgoing = (name: string): string[] => {
    const state = definition.States[name];
    return [state.Next, state.Default,
      ...(state.Choices ?? []).map((choice) => choice.Next),
      ...(state.Catch ?? []).map((item) => item.Next)].filter((item): item is string => Boolean(item));
  };
  const reachable = new Set<string>();
  const pending = [definition.StartAt];
  while (pending.length > 0) {
    const name = pending.pop()!;
    if (reachable.has(name)) continue;
    reachable.add(name);
    const state = definition.States[name];
    assert.ok(state, `missing state: ${name}`);
    pending.push(...outgoing(name));
  }
  assert.equal(Object.keys(definition.States).length, 40);
  assert.equal(reachable.size, 40);

  const names = Object.keys(definition.States);
  const reachFrom = (start: string): Set<string> => {
    const seen = new Set<string>();
    const work = [start];
    while (work.length > 0) {
      const name = work.pop()!;
      if (seen.has(name)) continue;
      seen.add(name);
      work.push(...outgoing(name));
    }
    return seen;
  };
  const reachability = new Map(names.map((name) => [name, reachFrom(name)]));
  const remaining = new Set(names);
  const cycles: string[][] = [];
  while (remaining.size > 0) {
    const first = remaining.values().next().value as string;
    const component = [...remaining].filter((name) =>
      reachability.get(first)!.has(name) && reachability.get(name)!.has(first));
    component.forEach((name) => remaining.delete(name));
    if (component.length > 1) cycles.push(component.sort());
  }
  assert.deepEqual(cycles.sort((left, right) => left[0].localeCompare(right[0])), [
    ['CheckStartDeadline', 'GetStreamMetadata', 'StreamStatus', 'WaitForLive'],
    ['CollectComments', 'CollectionEndChoice', 'CommitCheckpoint', 'ComputePollingWait',
      'RegisterBatches', 'SendRegisteredBatches', 'WaitForPolling'],
    ['FinalAttemptChoice', 'FinalMetadataChoice', 'GetFinalStreamMetadata',
      'PrepareFinalMetadataAttempt', 'WaitFinalMetadata'],
    ['PrepareStartRecoveryAttempt', 'StartCollection', 'StartRecoveryChoice', 'WaitStartRecovery'],
  ]);
});

test('connects collection states in registration-before-send and send-before-checkpoint order', () => {
  const states = resources().definition.States;
  assert.equal(resources().definition.StartAt, 'InitializeCollectionWorkflow');
  assert.equal(states.InitializeCollectionWorkflow.Next, 'GetStreamMetadata');
  assert.equal(states.StreamStatus.Choices?.find((choice) => choice.Next === 'ValidateLiveMetadata')?.Next,
    'ValidateLiveMetadata');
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
    'CheckLiveStartDeadline', 'CommitCheckpoint', 'ComputePollingWait', 'WaitForPolling',
    'PrepareStartRecoveryAttempt', 'MarkCollectionFailed',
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

test('checks the 30-minute deadline before every LIVE start and uses distinct failure codes', () => {
  const states = resources().definition.States;
  const expectedCondition = '{% $toMillis($states.context.State.EnteredTime) >= '
    + '$toMillis($states.input.streamStartDeadline) %}';
  assert.equal(states.CheckStartDeadline.Choices?.[0].Condition, expectedCondition);
  assert.equal(states.CheckStartDeadline.Choices?.[0].Next, 'FailStreamStartTimeout');
  assert.equal(states.CheckStartDeadline.Default, 'WaitForLive');
  assert.equal(states.CheckLiveStartDeadline.Choices?.[0].Condition, expectedCondition);
  assert.equal(states.CheckLiveStartDeadline.Choices?.[0].Next, 'FailStreamStartTimeout');
  assert.equal(states.ValidateLiveMetadata.Choices?.[0].Next, 'PrepareCollectionStart');
  assert.equal(states.PrepareCollectionStart.Next, 'CheckLiveStartDeadline');
  assert.equal(states.CheckLiveStartDeadline.Default, 'StartCollection');
  assert.equal(states.ValidateLiveMetadata.Default, 'FailLiveChatUnavailable');
  assert.equal(states.StreamStatus.Default, 'FailBeforeCollection');
  assert.equal(states.GetStreamMetadata.Catch?.[0].Next, 'CheckStartDeadline');
  assert.equal(states.FailStreamStartTimeout.Error, 'STREAM_START_TIMEOUT');
  assert.equal(states.FailLiveChatUnavailable.Error, 'LIVE_CHAT_UNAVAILABLE');
  assert.equal(states.FailBeforeCollection.Error, 'COLLECTION_NOT_STARTED');

  const deadline = Date.parse('2026-12-05T00:30:00.000Z');
  const beforeDeadline = ['2026-12-05T00:29:59.999Z'];
  const atOrAfterDeadline = ['2026-12-05T00:30:00.000Z', '2026-12-05T00:30:00.001Z'];
  assert.ok(beforeDeadline.every((value) => Date.parse(value) < deadline));
  assert.ok(atOrAfterDeadline.every((value) => Date.parse(value) >= deadline));
  assert.equal(states.WaitForLive.Next, 'GetStreamMetadata');
  assert.equal(states.GetStreamMetadata.Next, 'StreamStatus');
  assert.equal(states.WaitStartRecovery.Next, 'StartCollection',
    '結果不明の回収では初回開始済みのJobをdeadlineで遮断しない');
});

test('projects only the public execution input into initialized workflow state', () => {
  const output = resources().definition.States.InitializeCollectionWorkflow.Output ?? '';
  assert.match(output, /'youtubeVideoId': \$states\.input\.youtubeVideoId/);
  assert.doesNotMatch(output, /\$merge\(\[\$states\.input/);
  assert.doesNotMatch(output, /apiKey|comments|unknownField/);
  assert.match(output, /'startRecoveryAttempt': 0/);
});

test('passes only Operation Contract fields to direct Lambda resources', () => {
  const states = resources().definition.States;
  const tasks = Object.entries(states).filter(([, state]) => state.Type === 'Task');
  assert.equal(tasks.length, 8);
  const dataCollectorTasks = new Set(['GetStreamMetadata', 'CollectComments',
    'SendRegisteredBatches', 'GetFinalStreamMetadata']);
  for (const [name, state] of tasks) {
    assert.match(state.Resource ?? '', dataCollectorTasks.has(name)
      ? /^GETATT:DataCollector/ : /^GETATT:StreamMetadata/, name);
    assert.doesNotMatch(JSON.stringify(state), /arn:aws:states:::lambda:invoke/);
    assert.equal(typeof state.Parameters, 'object');
    const parameters = state.Parameters as Record<string, unknown>;
    assert.ok(parameters.operation ?? parameters['operation.$'], name);
  }
  assert.deepEqual(Object.keys(states.GetStreamMetadata.Parameters as Record<string, unknown>).sort(), ['operation', 'youtubeVideoId.$']);
  assert.deepEqual(Object.keys(states.RegisterBatches.Parameters as Record<string, unknown>).sort(),
    ['batches.$', 'collectionJobId.$', 'executionArn.$', 'observationStartedAt.$', 'operation', 'streamId.$']);
  assert.deepEqual(Object.keys(states.SendRegisteredBatches.Parameters as Record<string, unknown>).sort(),
    ['collectionJobId.$', 'operation', 'pendingPage.$', 'registeredBatchCount.$', 'streamId.$']);
  const expectedStopKeys = ['collectedCommentCount.$', 'collectionJobId.$', 'collectionStatus.$',
    'collectionStoppedAt.$', 'endedAt.$', 'errorCode.$', 'executionArn.$', 'lastPageToken.$',
    'operation', 'startedAt.$', 'stopReason.$', 'streamId.$', 'title.$', 'youtubeVideoId.$'];
  for (const name of ['StopCollectionCompleted', 'StopCollectionFailed']) {
    const parameters = states[name].Parameters as Record<string, unknown>;
    assert.deepEqual(Object.keys(parameters).sort(), expectedStopKeys, name);
    assert.equal(parameters.operation, 'STOP_COLLECTION', name);
  }
});

test('retries only classified transient errors and preserves special outcome handling', () => {
  const states = resources().definition.States;
  for (const [name, state] of Object.entries(states).filter(([, item]) => item.Type === 'Task')) {
    assert.deepEqual(state.Retry?.[1].ErrorEquals, ['Sandbox.Timedout', 'States.Timeout'], name);
    assert.equal(state.Retry?.[1].MaxAttempts, 2, name);
  }
  const collectRetries = states.CollectComments.Retry ?? [];
  assert.deepEqual(collectRetries[0].ErrorEquals, [
    'Lambda.ClientExecutionTimeoutException', 'Lambda.ServiceException', 'Lambda.AWSLambdaException',
    'Lambda.SdkClientException', 'Lambda.TooManyRequestsException',
  ]);
  assert.equal(collectRetries[0].MaxAttempts, 6);
  assert.deepEqual(collectRetries[1].ErrorEquals, ['Sandbox.Timedout', 'States.Timeout']);
  assert.equal(collectRetries[1].MaxAttempts, 2);
  assert.deepEqual(collectRetries[2].ErrorEquals,
    ['YOUTUBE_TRANSIENT', 'SSM_TRANSIENT', 'S3_TRANSIENT', 'SQS_TRANSIENT', 'TIME_BUDGET']);
  assert.equal(collectRetries[2].MaxAttempts, 3);
  assert.ok(states.SendRegisteredBatches.Retry?.[2].ErrorEquals.includes('SQS_SEND_OUTCOME_UNKNOWN'));
  assert.ok(states.RegisterBatches.Retry?.[2].ErrorEquals.includes('COMMIT_OUTCOME_UNKNOWN'));
  assert.equal(states.GetFinalStreamMetadata.Retry?.length, 2,
    '最終メタデータは明示カウンタを使い、アプリケーションRetryを重ねない');
  assert.deepEqual(states.CollectComments.Catch?.[0], {
    ErrorEquals: ['LIVE_CHAT_ENDED'], Next: 'LiveChatEndedAfterCollectionChoice', ResultPath: '$.caughtError',
  });
  assert.equal(states.LiveChatEndedAfterCollectionChoice.Choices?.[0].Variable,
    '$.checkpoint.observationStartedAt');
  assert.equal(states.LiveChatEndedAfterCollectionChoice.Choices?.[0].Next, 'PrepareFinalization');
  assert.equal(states.LiveChatEndedAfterCollectionChoice.Default, 'MarkCollectionFailed');
  assert.deepEqual(states.CollectComments.Catch?.[1].ErrorEquals, ['States.ALL']);
  assert.ok(states.GetStreamMetadata.Catch?.[0].ErrorEquals.includes('Sandbox.Timedout'));
  assert.ok(states.GetStreamMetadata.Catch?.[0].ErrorEquals.includes('States.Timeout'));
  assert.ok(states.GetFinalStreamMetadata.Catch?.[0].ErrorEquals.includes('Sandbox.Timedout'));
  assert.ok(states.GetFinalStreamMetadata.Catch?.[0].ErrorEquals.includes('States.Timeout'));
  assert.equal(states.PrepareFinalMetadataAttempt.Next, 'GetFinalStreamMetadata');
  assert.match(states.PrepareFinalMetadataAttempt.Output ?? '', /finalMetadataAttempt.*\+ 1/);
  assert.equal(states.FinalAttemptChoice.Choices?.[0].NumericLessThan, 5);
  assert.equal(states.FinalAttemptChoice.Choices?.[0].Next, 'WaitFinalMetadata');
  assert.equal(states.FinalAttemptChoice.Default, 'MarkFinalMetadataUnavailable');
});

test('recovers an ambiguous START_COLLECTION with the exact same input and a bounded loop', () => {
  const states = resources().definition.States;
  const recovery = states.StartCollection.Catch?.[0];
  assert.equal(recovery?.Next, 'PrepareStartRecoveryAttempt');
  for (const error of ['COMMIT_OUTCOME_UNKNOWN', 'DB_CONNECTION_TRANSIENT', 'Sandbox.Timedout',
    'States.Timeout', 'Lambda.ServiceException']) {
    assert.ok(recovery?.ErrorEquals.includes(error), error);
  }
  assert.equal(recovery?.ErrorEquals.includes('STATE_CONFLICT'), false);
  assert.deepEqual(states.StartCollection.Catch?.[1].ErrorEquals, ['States.ALL']);
  assert.equal(states.StartCollection.Catch?.[1].Next, 'FailBeforeCollection');
  assert.match(states.PrepareStartRecoveryAttempt.Output ?? '', /startRecoveryAttempt.*\+ 1/);
  assert.equal(states.StartRecoveryChoice.Choices?.[0].NumericLessThan, 3);
  assert.equal(states.StartRecoveryChoice.Choices?.[0].Next, 'WaitStartRecovery');
  assert.equal(states.StartRecoveryChoice.Default, 'FailStartCollectionOutcomeUnknown');
  assert.equal(states.WaitStartRecovery.Next, 'StartCollection');
  assert.equal(states.FailStartCollectionOutcomeUnknown.Error, 'START_COLLECTION_OUTCOME_UNKNOWN');
  assert.equal((states.StartCollection.Parameters as Record<string, unknown>)['executionArn.$'], '$.executionArn');
  assert.equal((states.StartCollection.Parameters as Record<string, unknown>)['collectionStartedAt.$'],
    '$.collectionStartedAt');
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
    streamMetadata: { youtubeVideoId: 'v'.repeat(128), youtubeChannelId: 'c'.repeat(128),
      channelName: 'チャンネル'.repeat(50), title: '配信タイトル'.repeat(100),
      startedAt: '2026-12-05T00:00:00.000000Z', endedAt: null,
      youtubeLiveChatId: 'l'.repeat(128), streamStatus: 'LIVE' },
    checkpoint: { nextPageToken: 't'.repeat(1024), observationStartedAt: '2026-12-05T00:00:00.000000Z',
      pollingIntervalMillis: 1001, collectedCommentCount: '9223372036854775807' },
    collectResult: { pendingPage: { requestPageToken: 'r'.repeat(1024), responseNextPageToken: 'n'.repeat(1024),
      snapshotObjectKey: `outbox/youtube/collection-jobs/${collectionJobId}/pages/${'a'.repeat(64)}.json`,
      snapshotSha256: 'f'.repeat(64), observationStartedAt: '2026-12-05T00:00:00.000000Z',
      pollingIntervalMillis: 1001, offlineAt: null, collectedCommentCount: '9223372036854775807', batches } },
    registerResult: { registeredBatchCount: 500 },
    caughtError: { Error: 'SQS_SEND_OUTCOME_UNKNOWN', Cause: '接続結果不明'.repeat(4096) },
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
