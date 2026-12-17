/**
 * Data CollectorとStream Metadataを接続する収集専用Standard Workflow。
 * 分析完了は後続Workflowの責務とし、STOP_COLLECTION成功を収集の終端とする。
 */
import { Duration, RemovalPolicy } from 'aws-cdk-lib';
import { Alarm, ComparisonOperator, TreatMissingData } from 'aws-cdk-lib/aws-cloudwatch';
import { Effect, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { IFunction } from 'aws-cdk-lib/aws-lambda';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import { Construct } from 'constructs';

export interface CollectionWorkflowProps {
  readonly resourceNamePrefix: string;
  readonly dataCollectorFunction: IFunction;
  readonly streamMetadataFunction: IFunction;
}

export interface CollectionWorkflowResources {
  readonly stateMachine: sfn.StateMachine;
  readonly logGroup: LogGroup;
  readonly role: Role;
}

const LAMBDA_SERVICE_ERRORS = [
  'Lambda.ClientExecutionTimeoutException',
  'Lambda.ServiceException',
  'Lambda.AWSLambdaException',
  'Lambda.SdkClientException',
  'Lambda.TooManyRequestsException',
];

const LAMBDA_EXECUTION_TIMEOUT_ERRORS = [
  'Sandbox.Timedout',
  sfn.Errors.TIMEOUT,
];

const DATA_COLLECTOR_TRANSIENT_ERRORS = [
  'YOUTUBE_TRANSIENT',
  'SSM_TRANSIENT',
  'S3_TRANSIENT',
  'SQS_TRANSIENT',
  'TIME_BUDGET',
];

const STREAM_METADATA_TRANSIENT_ERRORS = [
  'DB_CONNECTION_TRANSIENT',
  'DB_TRANSACTION_TRANSIENT',
  'COMMIT_OUTCOME_UNKNOWN',
  'TIME_BUDGET',
];

const START_COLLECTION_RECOVERY_ERRORS = [
  ...LAMBDA_SERVICE_ERRORS,
  ...LAMBDA_EXECUTION_TIMEOUT_ERRORS,
  ...STREAM_METADATA_TRANSIENT_ERRORS,
];

function addLambdaServiceRetry(task: tasks.LambdaInvoke): void {
  task.addRetry({
    errors: LAMBDA_SERVICE_ERRORS,
    interval: Duration.seconds(2),
    backoffRate: 2,
    maxAttempts: 6,
    jitterStrategy: sfn.JitterType.FULL,
  });
}

function addLambdaExecutionTimeoutRetry(task: tasks.LambdaInvoke): void {
  task.addRetry({
    errors: LAMBDA_EXECUTION_TIMEOUT_ERRORS,
    interval: Duration.seconds(2),
    backoffRate: 2,
    maxAttempts: 2,
  });
}

function addDataCollectorRetry(task: tasks.LambdaInvoke, errors = DATA_COLLECTOR_TRANSIENT_ERRORS): void {
  task.addRetry({
    errors,
    interval: Duration.seconds(2),
    backoffRate: 2,
    maxAttempts: 3,
  });
}

function addStreamMetadataRetry(task: tasks.LambdaInvoke): void {
  task.addRetry({
    errors: STREAM_METADATA_TRANSIENT_ERRORS,
    interval: Duration.seconds(2),
    backoffRate: 2,
    maxAttempts: 3,
  });
}

function lambdaTask(
  scope: Construct,
  id: string,
  lambdaFunction: IFunction,
  payload: sfn.TaskInput,
  resultPath: string,
): tasks.LambdaInvoke {
  const task = new tasks.LambdaInvoke(scope, id, {
    lambdaFunction,
    payload,
    payloadResponseOnly: true,
    resultPath,
    taskTimeout: sfn.Timeout.duration(Duration.seconds(65)),
    retryOnServiceExceptions: false,
  });
  addLambdaServiceRetry(task);
  addLambdaExecutionTimeoutRetry(task);
  return task;
}

function alarm(scope: Construct, id: string, metric: ReturnType<sfn.StateMachine['metricFailed']>): void {
  new Alarm(scope, id, {
    metric,
    threshold: 1,
    evaluationPeriods: 1,
    comparisonOperator: ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
    treatMissingData: TreatMissingData.NOT_BREACHING,
  });
}

/** 収集Workflowと、その実行Role・ログ・通知ActionなしAlarmを作成する。 */
export function createCollectionWorkflow(
  scope: Construct,
  props: CollectionWorkflowProps,
): CollectionWorkflowResources {
  const initialize = sfn.Pass.jsonata(scope, 'InitializeCollectionWorkflow', {
    outputs: "{% {'youtubeVideoId': $states.input.youtubeVideoId, " +
      "'executionArn': $states.context.Execution.Id, " +
      "'streamStartWaitStartedAt': $states.context.Execution.StartTime, " +
      "'streamStartDeadline': $fromMillis($toMillis($states.context.Execution.StartTime) + 1800000), " +
      "'collectionFailed': false, 'errorCode': null, 'finalMetadataAttempt': 0, 'startRecoveryAttempt': 0, " +
      "'checkpoint': {'nextPageToken': null, 'observationStartedAt': null, " +
      "'pollingIntervalMillis': null, 'collectedCommentCount': '0'}} %}",
  });

  const getStreamMetadata = lambdaTask(scope, 'GetStreamMetadata', props.dataCollectorFunction,
    sfn.TaskInput.fromObject({
      operation: 'GET_STREAM_METADATA',
      youtubeVideoId: sfn.JsonPath.stringAt('$.youtubeVideoId'),
    }), '$.streamMetadata');
  addDataCollectorRetry(getStreamMetadata, ['YOUTUBE_TRANSIENT', 'SSM_TRANSIENT', 'TIME_BUDGET']);

  const streamStatus = new sfn.Choice(scope, 'StreamStatus');
  const checkStartDeadline = sfn.Choice.jsonata(scope, 'CheckStartDeadline');
  const checkLiveStartDeadline = sfn.Choice.jsonata(scope, 'CheckLiveStartDeadline');
  const waitForLive = new sfn.Wait(scope, 'WaitForLive', { time: sfn.WaitTime.duration(Duration.seconds(30)) });
  const endWithoutCollection = new sfn.Succeed(scope, 'EndWithoutCollection', {
    comment: '配信終了済みのためCollection Jobを作成せず正常終了する',
  });
  const failStreamStartTimeout = new sfn.Fail(scope, 'FailStreamStartTimeout', {
    error: 'STREAM_START_TIMEOUT',
    cause: 'The stream did not become collectible within 30 minutes',
  });
  const failLiveChatUnavailable = new sfn.Fail(scope, 'FailLiveChatUnavailable', {
    error: 'LIVE_CHAT_UNAVAILABLE',
    cause: 'The live stream does not expose the metadata required for collection',
  });
  const failBeforeCollection = new sfn.Fail(scope, 'FailBeforeCollection', {
    error: 'COLLECTION_NOT_STARTED',
    cause: 'Collection could not be started safely',
  });
  const validateLiveMetadata = new sfn.Choice(scope, 'ValidateLiveMetadata');
  const prepareCollectionStart = sfn.Pass.jsonata(scope, 'PrepareCollectionStart', {
    outputs: "{% $merge([$states.input, {'collectionStartedAt': $states.context.State.EnteredTime}]) %}",
  });

  const startCollection = lambdaTask(scope, 'StartCollection', props.streamMetadataFunction,
    sfn.TaskInput.fromObject({
      operation: 'START_COLLECTION',
      executionArn: sfn.JsonPath.stringAt('$.executionArn'),
      collectionStartedAt: sfn.JsonPath.stringAt('$.collectionStartedAt'),
      stream: {
        youtubeChannelId: sfn.JsonPath.stringAt('$.streamMetadata.youtubeChannelId'),
        channelName: sfn.JsonPath.stringAt('$.streamMetadata.channelName'),
        youtubeVideoId: sfn.JsonPath.stringAt('$.streamMetadata.youtubeVideoId'),
        youtubeLiveChatId: sfn.JsonPath.stringAt('$.streamMetadata.youtubeLiveChatId'),
        title: sfn.JsonPath.stringAt('$.streamMetadata.title'),
        startedAt: sfn.JsonPath.stringAt('$.streamMetadata.startedAt'),
      },
    }), '$.collection');
  addStreamMetadataRetry(startCollection);
  const prepareStartRecoveryAttempt = sfn.Pass.jsonata(scope, 'PrepareStartRecoveryAttempt', {
    outputs: "{% $merge([$states.input, {'startRecoveryAttempt': $states.input.startRecoveryAttempt + 1}]) %}",
  });
  const startRecoveryChoice = new sfn.Choice(scope, 'StartRecoveryChoice');
  const waitStartRecovery = new sfn.Wait(scope, 'WaitStartRecovery', {
    time: sfn.WaitTime.duration(Duration.seconds(30)),
  });
  const failStartOutcomeUnknown = new sfn.Fail(scope, 'FailStartCollectionOutcomeUnknown', {
    error: 'START_COLLECTION_OUTCOME_UNKNOWN',
    cause: 'The collection job may have been committed but its identifiers could not be recovered',
  });

  const collectComments = lambdaTask(scope, 'CollectComments', props.dataCollectorFunction,
    sfn.TaskInput.fromObject({
      operation: 'COLLECT_COMMENTS',
      streamId: sfn.JsonPath.stringAt('$.collection.streamId'),
      collectionJobId: sfn.JsonPath.stringAt('$.collection.collectionJobId'),
      youtubeVideoId: sfn.JsonPath.stringAt('$.youtubeVideoId'),
      youtubeLiveChatId: sfn.JsonPath.stringAt('$.streamMetadata.youtubeLiveChatId'),
      streamStartedAt: sfn.JsonPath.stringAt('$.streamMetadata.startedAt'),
      checkpoint: sfn.JsonPath.objectAt('$.checkpoint'),
    }), '$.collectResult');
  addDataCollectorRetry(collectComments);

  const registerBatches = lambdaTask(scope, 'RegisterBatches', props.streamMetadataFunction,
    sfn.TaskInput.fromObject({
      operation: 'REGISTER_BATCHES',
      streamId: sfn.JsonPath.stringAt('$.collection.streamId'),
      collectionJobId: sfn.JsonPath.stringAt('$.collection.collectionJobId'),
      executionArn: sfn.JsonPath.stringAt('$.executionArn'),
      observationStartedAt: sfn.JsonPath.stringAt('$.collectResult.pendingPage.observationStartedAt'),
      batches: sfn.JsonPath.listAt('$.collectResult.pendingPage.batches'),
    }), '$.registerResult');
  addStreamMetadataRetry(registerBatches);

  const sendRegisteredBatches = lambdaTask(scope, 'SendRegisteredBatches', props.dataCollectorFunction,
    sfn.TaskInput.fromObject({
      operation: 'SEND_REGISTERED_BATCHES',
      streamId: sfn.JsonPath.stringAt('$.collection.streamId'),
      collectionJobId: sfn.JsonPath.stringAt('$.collection.collectionJobId'),
      registeredBatchCount: sfn.JsonPath.numberAt('$.registerResult.registeredBatchCount'),
      pendingPage: sfn.JsonPath.objectAt('$.collectResult.pendingPage'),
    }), '$.sendResult');
  addDataCollectorRetry(sendRegisteredBatches,
    [...DATA_COLLECTOR_TRANSIENT_ERRORS, 'SQS_SEND_OUTCOME_UNKNOWN']);

  const commitCheckpoint = sfn.Pass.jsonata(scope, 'CommitCheckpoint', {
    outputs: "{% $merge([$states.input, {'checkpoint': $states.input.sendResult.checkpoint, " +
      "'lastOfflineAt': $states.input.sendResult.offlineAt, 'collectResult': null, " +
      "'registerResult': null, 'sendResult': null}]) %}",
  });
  const collectionEndChoice = new sfn.Choice(scope, 'CollectionEndChoice');
  const computePollingWait = sfn.Pass.jsonata(scope, 'ComputePollingWait', {
    outputs: "{% $merge([$states.input, {'pollWaitSeconds': " +
      "$max([1, $ceil($states.input.checkpoint.pollingIntervalMillis / 1000)])}]) %}",
  });
  const waitForPolling = sfn.Wait.jsonata(scope, 'WaitForPolling', {
    time: sfn.WaitTime.seconds('{% $states.input.pollWaitSeconds %}'),
  });

  const markCollectionFailed = sfn.Pass.jsonata(scope, 'MarkCollectionFailed', {
    outputs: "{% $merge([$states.input, {'collectionFailed': true, " +
      "'errorCode': $states.input.caughtError.Error}]) %}",
  });
  const liveChatEndedAfterCollectionChoice = new sfn.Choice(scope, 'LiveChatEndedAfterCollectionChoice');
  const prepareFinalization = sfn.Pass.jsonata(scope, 'PrepareFinalization', {
    outputs: "{% $merge([$states.input, {'collectionStoppedAt': $states.context.State.EnteredTime, " +
      "'finalMetadataAttempt': 0}]) %}",
  });
  const prepareFinalMetadataAttempt = sfn.Pass.jsonata(scope, 'PrepareFinalMetadataAttempt', {
    outputs: "{% $merge([$states.input, {'finalMetadataAttempt': $states.input.finalMetadataAttempt + 1}]) %}",
  });
  const getFinalMetadata = lambdaTask(scope, 'GetFinalStreamMetadata', props.dataCollectorFunction,
    sfn.TaskInput.fromObject({
      operation: 'GET_FINAL_STREAM_METADATA',
      youtubeVideoId: sfn.JsonPath.stringAt('$.youtubeVideoId'),
    }), '$.finalMetadata');
  const finalMetadataChoice = new sfn.Choice(scope, 'FinalMetadataChoice');
  const finalAttemptChoice = new sfn.Choice(scope, 'FinalAttemptChoice');
  const waitFinalMetadata = new sfn.Wait(scope, 'WaitFinalMetadata', {
    time: sfn.WaitTime.duration(Duration.seconds(30)),
  });
  const markFinalMetadataUnavailable = sfn.Pass.jsonata(scope, 'MarkFinalMetadataUnavailable', {
    outputs: "{% $merge([$states.input, {'collectionFailed': true, " +
      "'errorCode': $states.input.errorCode ? $states.input.errorCode : 'FINAL_METADATA_UNAVAILABLE'}]) %}",
  });

  const prepareCompletedStop = sfn.Pass.jsonata(scope, 'PrepareCompletedStop', {
    outputs: "{% $merge([$states.input, {'stopInput': {'operation': 'STOP_COLLECTION', " +
      "'streamId': $states.input.collection.streamId, 'collectionJobId': $states.input.collection.collectionJobId, " +
      "'executionArn': $states.input.executionArn, 'youtubeVideoId': $states.input.youtubeVideoId, " +
      "'title': $states.input.finalMetadata.title, 'startedAt': $states.input.finalMetadata.startedAt, " +
      "'endedAt': $states.input.finalMetadata.endedAt, 'collectionStoppedAt': $states.input.collectionStoppedAt, " +
      "'collectionStatus': 'COMPLETED', 'lastPageToken': $states.input.checkpoint.nextPageToken, " +
      "'collectedCommentCount': $states.input.checkpoint.collectedCommentCount, " +
      "'stopReason': 'STREAM_ENDED', 'errorCode': null}}]) %}",
  });
  const prepareFailedStop = sfn.Pass.jsonata(scope, 'PrepareFailedStop', {
    outputs: "{% $merge([$states.input, {'stopInput': {'operation': 'STOP_COLLECTION', " +
      "'streamId': $states.input.collection.streamId, 'collectionJobId': $states.input.collection.collectionJobId, " +
      "'executionArn': $states.input.executionArn, 'youtubeVideoId': $states.input.youtubeVideoId, " +
      "'title': $exists($states.input.finalMetadata.title) ? $states.input.finalMetadata.title : $states.input.streamMetadata.title, " +
      "'startedAt': $exists($states.input.finalMetadata.startedAt) ? $states.input.finalMetadata.startedAt : $states.input.streamMetadata.startedAt, " +
      "'endedAt': $exists($states.input.finalMetadata.endedAt) ? $states.input.finalMetadata.endedAt : null, " +
      "'collectionStoppedAt': $states.input.collectionStoppedAt, 'collectionStatus': 'FAILED', " +
      "'lastPageToken': $states.input.checkpoint.nextPageToken, " +
      "'collectedCommentCount': $states.input.checkpoint.collectedCommentCount, " +
      "'stopReason': 'COLLECTION_FAILED', " +
      "'errorCode': $states.input.errorCode ? $states.input.errorCode : 'COLLECTION_FAILED'}}]) %}",
  });

  const stopPayload = () => sfn.TaskInput.fromObject({
    operation: 'STOP_COLLECTION',
    streamId: sfn.JsonPath.stringAt('$.stopInput.streamId'),
    collectionJobId: sfn.JsonPath.stringAt('$.stopInput.collectionJobId'),
    executionArn: sfn.JsonPath.stringAt('$.stopInput.executionArn'),
    youtubeVideoId: sfn.JsonPath.stringAt('$.stopInput.youtubeVideoId'),
    title: sfn.JsonPath.stringAt('$.stopInput.title'),
    startedAt: sfn.JsonPath.stringAt('$.stopInput.startedAt'),
    endedAt: sfn.JsonPath.stringAt('$.stopInput.endedAt'),
    collectionStoppedAt: sfn.JsonPath.stringAt('$.stopInput.collectionStoppedAt'),
    collectionStatus: sfn.JsonPath.stringAt('$.stopInput.collectionStatus'),
    lastPageToken: sfn.JsonPath.stringAt('$.stopInput.lastPageToken'),
    collectedCommentCount: sfn.JsonPath.stringAt('$.stopInput.collectedCommentCount'),
    stopReason: sfn.JsonPath.stringAt('$.stopInput.stopReason'),
    errorCode: sfn.JsonPath.stringAt('$.stopInput.errorCode'),
  });
  const stopCompleted = lambdaTask(scope, 'StopCollectionCompleted', props.streamMetadataFunction,
    stopPayload(), '$.stopResult');
  addStreamMetadataRetry(stopCompleted);
  const stopFailed = lambdaTask(scope, 'StopCollectionFailed', props.streamMetadataFunction,
    stopPayload(), '$.stopResult');
  addStreamMetadataRetry(stopFailed);

  const collectionSucceeded = new sfn.Succeed(scope, 'CollectionOrchestrationSucceeded', {
    comment: '収集完了。analysisStatus=FINALIZINGは後続Workflowの責務',
  });
  const collectionFailed = new sfn.Fail(scope, 'CollectionOrchestrationFailed', {
    error: 'COLLECTION_FAILED',
    cause: 'Collection stopped in FAILED state',
  });
  const stopCollectionFailed = new sfn.Fail(scope, 'StopCollectionPersistenceFailed', {
    error: 'STOP_COLLECTION_FAILED',
    cause: 'Collection terminal state could not be persisted',
  });

  initialize.next(getStreamMetadata).next(streamStatus);
  waitForLive.next(getStreamMetadata);
  streamStatus.when(sfn.Condition.stringEquals('$.streamMetadata.streamStatus', 'UPCOMING'), checkStartDeadline)
    .when(sfn.Condition.stringEquals('$.streamMetadata.streamStatus', 'ENDED'), endWithoutCollection)
    .when(sfn.Condition.stringEquals('$.streamMetadata.streamStatus', 'LIVE'), validateLiveMetadata)
    .otherwise(failBeforeCollection);
  checkStartDeadline
    .when(sfn.Condition.jsonata('{% $toMillis($states.context.State.EnteredTime) >= '
      + '$toMillis($states.input.streamStartDeadline) %}'), failStreamStartTimeout)
    .otherwise(waitForLive);
  checkLiveStartDeadline
    .when(sfn.Condition.jsonata('{% $toMillis($states.context.State.EnteredTime) >= '
      + '$toMillis($states.input.streamStartDeadline) %}'), failStreamStartTimeout)
    .otherwise(startCollection);
  validateLiveMetadata.when(sfn.Condition.and(
    sfn.Condition.isString('$.streamMetadata.startedAt'),
    sfn.Condition.isString('$.streamMetadata.youtubeLiveChatId'),
  ), prepareCollectionStart).otherwise(failLiveChatUnavailable);

  prepareCollectionStart.next(checkLiveStartDeadline);
  startCollection.next(collectComments).next(registerBatches)
    .next(sendRegisteredBatches).next(commitCheckpoint).next(collectionEndChoice);
  prepareStartRecoveryAttempt.next(startRecoveryChoice);
  startRecoveryChoice.when(sfn.Condition.numberLessThan('$.startRecoveryAttempt', 3), waitStartRecovery)
    .otherwise(failStartOutcomeUnknown);
  waitStartRecovery.next(startCollection);
  collectionEndChoice.when(sfn.Condition.isString('$.lastOfflineAt'), prepareFinalization)
    .otherwise(computePollingWait);
  computePollingWait.next(waitForPolling).next(collectComments);

  markCollectionFailed.next(prepareFinalization);
  liveChatEndedAfterCollectionChoice
    .when(sfn.Condition.isString('$.checkpoint.observationStartedAt'), prepareFinalization)
    .otherwise(markCollectionFailed);
  prepareFinalization.next(prepareFinalMetadataAttempt).next(getFinalMetadata).next(finalMetadataChoice);
  waitFinalMetadata.next(prepareFinalMetadataAttempt);
  finalAttemptChoice.when(sfn.Condition.numberLessThan('$.finalMetadataAttempt', 5), waitFinalMetadata)
    .otherwise(markFinalMetadataUnavailable);
  finalMetadataChoice.when(sfn.Condition.and(
    sfn.Condition.isString('$.finalMetadata.endedAt'),
    sfn.Condition.booleanEquals('$.collectionFailed', false),
  ), prepareCompletedStop)
    .when(sfn.Condition.isString('$.finalMetadata.endedAt'), prepareFailedStop)
    .otherwise(finalAttemptChoice);
  markFinalMetadataUnavailable.next(prepareFailedStop);
  prepareCompletedStop.next(stopCompleted).next(collectionSucceeded);
  prepareFailedStop.next(stopFailed).next(collectionFailed);

  getStreamMetadata.addCatch(checkStartDeadline, {
    errors: ['YOUTUBE_TRANSIENT', 'SSM_TRANSIENT', 'TIME_BUDGET',
      ...LAMBDA_SERVICE_ERRORS, ...LAMBDA_EXECUTION_TIMEOUT_ERRORS],
    resultPath: '$.caughtError',
  });
  getStreamMetadata.addCatch(failBeforeCollection, { errors: [sfn.Errors.ALL], resultPath: '$.caughtError' });
  startCollection.addCatch(prepareStartRecoveryAttempt, {
    errors: START_COLLECTION_RECOVERY_ERRORS,
    resultPath: '$.caughtError',
  });
  startCollection.addCatch(failBeforeCollection, { errors: [sfn.Errors.ALL], resultPath: '$.caughtError' });
  collectComments.addCatch(liveChatEndedAfterCollectionChoice, {
    errors: ['LIVE_CHAT_ENDED'], resultPath: '$.caughtError',
  });
  collectComments.addCatch(markCollectionFailed, { errors: [sfn.Errors.ALL], resultPath: '$.caughtError' });
  registerBatches.addCatch(markCollectionFailed, { errors: [sfn.Errors.ALL], resultPath: '$.caughtError' });
  sendRegisteredBatches.addCatch(markCollectionFailed, { errors: [sfn.Errors.ALL], resultPath: '$.caughtError' });
  getFinalMetadata.addCatch(finalAttemptChoice, {
    errors: ['YOUTUBE_TRANSIENT', 'SSM_TRANSIENT', 'TIME_BUDGET',
      ...LAMBDA_SERVICE_ERRORS, ...LAMBDA_EXECUTION_TIMEOUT_ERRORS],
    resultPath: '$.caughtError',
  });
  getFinalMetadata.addCatch(markFinalMetadataUnavailable, {
    errors: [sfn.Errors.ALL],
    resultPath: '$.caughtError',
  });
  stopCompleted.addCatch(stopCollectionFailed, { errors: [sfn.Errors.ALL], resultPath: '$.caughtError' });
  stopFailed.addCatch(stopCollectionFailed, { errors: [sfn.Errors.ALL], resultPath: '$.caughtError' });

  const role = new Role(scope, 'CollectionWorkflowRole', {
    roleName: `${props.resourceNamePrefix}-collection-workflow`,
    assumedBy: new ServicePrincipal('states.amazonaws.com'),
  });
  props.dataCollectorFunction.grantInvoke(role);
  props.streamMetadataFunction.grantInvoke(role);
  role.addToPolicy(new PolicyStatement({
    effect: Effect.ALLOW,
    actions: [
      'logs:CreateLogDelivery',
      'logs:GetLogDelivery',
      'logs:UpdateLogDelivery',
      'logs:DeleteLogDelivery',
      'logs:ListLogDeliveries',
      'logs:PutResourcePolicy',
      'logs:DescribeResourcePolicies',
      'logs:DescribeLogGroups',
    ],
    resources: ['*'],
  }));

  const logGroup = new LogGroup(scope, 'CollectionWorkflowLogGroup', {
    logGroupName: `/aws/vendedlogs/states/${props.resourceNamePrefix}-collection-workflow`,
    retention: RetentionDays.ONE_WEEK,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  const stateMachine = new sfn.StateMachine(scope, 'CollectionWorkflow', {
    stateMachineName: `${props.resourceNamePrefix}-collection-workflow`,
    stateMachineType: sfn.StateMachineType.STANDARD,
    definitionBody: sfn.DefinitionBody.fromChainable(initialize),
    queryLanguage: sfn.QueryLanguage.JSON_PATH,
    timeout: Duration.hours(24),
    role,
    logs: {
      destination: logGroup,
      level: sfn.LogLevel.ERROR,
      includeExecutionData: false,
    },
  });

  alarm(scope, 'CollectionWorkflowFailedAlarm', stateMachine.metricFailed({
    period: Duration.minutes(5), statistic: 'Sum',
  }));
  alarm(scope, 'CollectionWorkflowTimedOutAlarm', stateMachine.metricTimedOut({
    period: Duration.minutes(5), statistic: 'Sum',
  }));
  alarm(scope, 'CollectionWorkflowThrottledAlarm', stateMachine.metricThrottled({
    period: Duration.minutes(5), statistic: 'Sum',
  }));

  return { stateMachine, logGroup, role };
}
