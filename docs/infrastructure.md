# Stream Insight - Infrastructure Design

## 1. 概要

Stream Insight PoCをAWS上で動作させるためのインフラストラクチャ設計を定義する。

PoCでは以下を重視する。

- サーバレス中心の構成
- AWSマネージドサービスの活用
- 低コスト
- 高速な開発
- Infrastructure as Codeによる再現性
- 将来的なスケールアウトへの対応
- PoCの想定外利用による負荷・コスト増加の抑制

AWSリソースはAWS CDKで管理する。

---

## 2. 利用AWSサービス

PoCでは以下のAWSサービスを利用する。

| 用途                        | AWSサービス                            |
| --------------------------- | -------------------------------------- |
| フロントエンド配信          | Amazon S3                              |
| CDN / APIルーティング       | Amazon CloudFront                      |
| REST API                    | Amazon API Gateway                     |
| API処理                     | AWS Lambda                             |
| データ収集                  | AWS Lambda                             |
| 配信メタデータ保存          | AWS Lambda                             |
| コメント収集制御            | AWS Step Functions                     |
| コメント分析                | AWS Lambda                             |
| 分析完了確認・確定          | AWS Lambda                             |
| 非同期処理                  | Amazon SQS                             |
| Raw Data保存                | Amazon S3                              |
| 分析結果保存                | Amazon Aurora Serverless v2 PostgreSQL |
| API Key管理                 | AWS Systems Manager Parameter Store    |
| DB管理者認証情報管理（OAuth採用時はOAuth情報も含む） | AWS Secrets Manager |
| DBスキーマ適用              | Amazon RDS Data API                    |
| ログ・監視                  | Amazon CloudWatch                      |
| コスト監視                  | AWS Budgets                            |
| IaC                         | AWS CDK                                |

---

## 3. 全体構成

```text
                            Browser
                               │
                               │ Same Origin
                               ▼
                      ┌─────────────────┐
                      │   CloudFront    │
                      └───────┬─────────┘
                              │
                ┌─────────────┴─────────────┐
                │                           │
          Default Behavior              /api/*
                │                           │
                ▼                           ▼
       ┌─────────────────┐        ┌─────────────────┐
       │ S3 Frontend     │        │   API Gateway   │
       │   Next.js       │        │  Throttling     │
       └─────────────────┘        └────────┬────────┘
                                           │
                                           ▼
                                  ┌─────────────────┐
                                  │   API Lambda    │
                                  │ Reserved        │
                                  │ Concurrency     │
                                  └────────┬────────┘
                                           │
                                           ▼
                                  ┌────────────────────┐
                                  │ Aurora Serverless  │
                                  │ PostgreSQL         │
                                  └────────────────────┘


                      ┌─────────────────┐
                      │ Step Functions  │
                      │ Collection      │
                      │ Workflow        │
                      └────────┬────────┘
                               │
                               ▼
                      ┌─────────────────┐
                      │ Data Collector  │
                      │ Lambda          │
                      └───────┬─────────┘
                              │ API Key / OAuth 2.0
                              ▼
                      ┌─────────────────┐
                      │ YouTube Data API│
                      └─────────────────┘

Step Functions
      │
      │ Stream Metadata
      ▼
┌─────────────────┐
│ Stream Metadata │
│ Lambda          │
└────────┬────────┘
         │
         ▼
┌────────────────────┐
│ Aurora Serverless  │
│ PostgreSQL         │
└────────────────────┘

Data Collector Lambda
         │
         │ 1. Outbox Payload保存
         ▼
┌──────────────────┐
│ S3 Outbox        │
└────────┬─────────┘
         │
         │ 2. Auroraへ送信予定登録後、同じPayloadを送信
         ▼
    ┌─────────┐
    │   SQS   │
    └────┬────┘
         │
         ▼
┌─────────────────────┐
│ Analyzer Lambda     │
└──────────┬──────────┘
           │
      ┌────┴───────────────┐
      │                    │
      ▼                    ▼
┌──────────────────┐ ┌────────────────────┐
│ S3 Gateway       │ │ Aurora Serverless  │
│ VPC Endpoint     │ │ PostgreSQL         │
└────────┬─────────┘ └────────────────────┘
         │
         ▼
┌──────────────────┐
│ S3 Raw Data      │
└──────────────────┘
```

CloudFrontには以下の2つのOriginを設定する。

```text
Frontend S3
API Gateway
```

Default BehaviorではFrontend S3へルーティングし、
`/api/*`へのリクエストはAPI Gatewayへルーティングする。

これによりブラウザからFrontendとAPIを同一オリジンとして利用する。

PoCではAPI利用者向けの認証・認可は実装しないため、
API GatewayおよびAPI Lambdaに利用量・同時実行数の上限を設定し、
想定外の大量アクセスによる負荷およびコスト増加を抑制する。

Step Functionsは収集開始時に配信メタデータを永続化した後、
Data Collector Lambdaを繰り返し呼び出し、
配信終了までLive Chat取得を継続する。

---

## 4. AWSリージョン

PoCでは以下のリージョンを利用する。

```text
ap-northeast-1
```

東京リージョンを利用する。

理由：

- 日本国内からのアクセスを想定
- レイテンシ低減
- 利用予定サービスが利用可能
- 運用上分かりやすい

---

## 5. ネットワーク

### 5.1. VPC

Aurora Serverless v2を利用するため、VPCを構築する。

```text
VPC
├── Private Subnet AZ-A
└── Private Subnet AZ-C
```

PoCではAuroraをPrivate Subnetへ配置する。

Auroraへ直接アクセスするLambdaについてもVPC内へ配置する。

---

### 5.2. Lambda配置方針

Lambdaの責務に応じてVPC内外を分離する。

```text
VPC外
└── Data Collector Lambda
      ↓
   YouTube Data API

VPC内
├── Stream Metadata Lambda
├── Analyzer Lambda
├── Analysis Finalizer Lambda
├── API Lambda
├── Aurora PostgreSQL
└── S3 Gateway VPC Endpoint

VPC外
└── Migration Lambda
      ↓ HTTPS
    RDS Data API
      ↓
    Aurora PostgreSQL
```

Data Collector LambdaはAuroraへ直接接続しない。

これによりData Collector LambdaはVPC外からYouTube Data APIへアクセスでき、
YouTube Data APIアクセスのためだけにNAT Gatewayを配置することを避ける。

Analyzer LambdaからRaw Data S3へのアクセスには、
S3 Gateway VPC Endpointを利用する。

---

### 5.3. Public Subnet

PoCでは原則としてPublic Subnet上にEC2等のサーバーは配置しない。

サーバレスサービスを中心とするため、
インターネット公開用のEC2インスタンスやALBは使用しない。

---

### 5.4. NAT Gateway / VPC Endpoint

PoCではコスト削減のため、
NAT Gatewayは原則として使用しない。

VPC内LambdaからAWSサービスへアクセスする場合は、
通信先に応じてVPC Endpointを利用する。

Analyzer LambdaはPrivate Subnet内からRaw Data S3へアクセスするため、
S3 Gateway VPC Endpointを必須構成とする。

```text
VPC
├── Private Subnet
│   ├── Stream Metadata Lambda
│   ├── Analyzer Lambda
│   ├── API Lambda
│   └── Aurora PostgreSQL
│
└── S3 Gateway VPC Endpoint
        ↓
    Raw Data S3
```

S3 Gateway VPC Endpointは、
Analyzer Lambdaが配置されるPrivate SubnetのRoute Tableに関連付ける。

Endpoint PolicyおよびRaw Data S3のBucket Policyでは、
Analyzer LambdaによるRaw Data保存に必要なアクセスのみを許可する。

Stream Metadata Lambda、Analyzer Lambda、Analysis Finalizer LambdaおよびAPI LambdaはIAM DB認証を利用し、
Aurora管理者Secretへアクセスしない。
IAM認証トークンはLambda実行Roleの一時認証情報を使って実行環境内で署名生成するため、
トークン生成のためのSecrets Manager、RDS API、STSへの実行時通信は行わない。

DBスキーマ適用用のMigration LambdaはVPC外へ配置し、
HTTPSのRDS Data APIからAuroraへSQLを実行する。
Migration Lambda自身はAuroraのPrivate EndpointやSecrets Manager APIへ直接接続しないため、
Migration用のNAT GatewayおよびInterface VPC Endpointは作成しない。

VPC内コンポーネントが実行時にアクセスするAWSサービスについては、
インターネット接続またはVPC Endpointが必要かを確認し、
NAT Gatewayを使用せずに必要な通信経路を確保する。

PoC時点の主な通信経路は以下とする。

| コンポーネント         | 接続先                                  | 通信経路                |
| ---------------------- | --------------------------------------- | ----------------------- |
| Data Collector Lambda  | YouTube Data API                        | VPC外からインターネット |
| Data Collector Lambda  | S3 / SQS / Parameter Store / Secrets Manager | VPC外からAWSサービス |
| Stream Metadata Lambda | Aurora PostgreSQL Writer Endpoint       | VPC内、TCP 5432         |
| Analyzer Lambda        | Aurora PostgreSQL Writer Endpoint       | VPC内、TCP 5432         |
| Analyzer Lambda        | Raw Data S3                             | S3 Gateway VPC Endpoint |
| Analysis Finalizer Lambda | Aurora PostgreSQL Writer Endpoint    | VPC内、TCP 5432         |
| API Lambda             | Aurora PostgreSQL Cluster Endpoint      | VPC内、TCP 5432         |
| Migration Lambda       | RDS Data API / Aurora管理者Secret       | VPC外からAWSサービス    |

Outboxの保存とSQS送信はVPC外のData Collector Lambdaが行い、
Stream Metadata LambdaはAuroraへの登録だけを行う。
この変更によるInterface VPC EndpointおよびNAT Gatewayの追加は行わない。

新たにVPC内Lambdaから他のAWSサービスへアクセスする必要が生じた場合は、
対象サービスのVPC Endpoint追加を検討する。

---

## 6. Lambda

PoCでは以下のLambda Functionを作成する。

### 6.1. Data Collector Lambda

役割：

- YouTube Data APIへのアクセス
- 検証済みのAPI Key方式によるYouTube Data APIアクセス
- 配信情報取得
- Live Chat ID取得
- コメント取得
- 初回の正常なコメント取得要求に対応する`observationStartedAt`の返却
- `nextPageToken`取得
- ポーリング間隔取得
- コメントバッチ単位の`batchId`生成
- S3 OutboxへのコメントバッチPayload保存
- Auroraへの登録が完了したOutbox PayloadのSQSへの送信
- Step Functionsへの取得結果返却

想定Function名：

```text
stream-insight-data-collector
```

初期設定値：

| 項目 | 設定値 |
| --- | ---: |
| Runtime | Node.js 24.x |
| Memory | 512 MB |
| Timeout | 60秒 |
| Reserved Concurrency | 2 |
| Log retention | 7日 |
| VPC | 配置しない |

Environment Variableには機密値を直接設定せず、次のResource名と非機密設定だけを渡す。

```text
RAW_DATA_BUCKET_NAME
COMMENT_QUEUE_URL
YOUTUBE_AUTH_MODE=API_KEY
YOUTUBE_API_KEY_PARAMETER_NAME=/stream-insight/<environment>/youtube/api-key
MAX_MESSAGE_BODY_BYTES=921600
NODE_OPTIONS=--enable-source-maps
```

`YOUTUBE_AUTH_MODE`は公開・非所有ライブに対するAPI Key実地検証の成功結果に基づき、
`API_KEY`に確定する。OAuth用Environment Variable、SecretおよびToken更新処理は追加しない。

Data Collector LambdaはYouTube Data APIへアクセスするため、
VPC外へ配置する。

配信メタデータはStep Functions経由でStream Metadata Lambdaへ渡す。

配信終了まで単一のLambdaを実行し続けず、
1回の実行では一定範囲のコメント取得のみを行う。

継続取得に必要な`nextPageToken`等はStep Functionsへ返却する。

取得したコメントは最初にPage SnapshotとしてS3へ固定する。
そのSnapshotから内部`streamId`、`collectionJobId`および`batchId`を含む
SQS送信用Payloadを決定的に生成し、送信前にS3 Batch Outboxへ保存する。
Data Collectorは`batchId`、Outboxオブジェクトキー、Payload SHA-256をStep Functionsへ返す。

Step FunctionsはStream Metadata Lambdaによる`collection_job_batches`への登録完了後、
Data Collectorを送信モードで呼び出す。
送信モードはS3 Outboxから登録済みPayloadを読み出し、SHA-256を検証してSQSへ送信する。
送信結果が不明な場合もYouTube APIを再取得せず、同じPayloadを再送信する。

---

### 6.2. Stream Metadata Lambda

役割：

- `START_COLLECTION`による`channels`、`streams`および`collection_jobs`の開始登録
- `REGISTER_BATCHES`による観測開始時刻、`stream_metrics`および送信前Batchの冪等登録
- `STOP_COLLECTION`による最終配信メタデータとCollection Job終端状態の同時更新
- `MARK_ANALYSIS_FAILED`によるFinalizer失敗状態の記録
- Step Functionsへの内部`streamId`および`collectionJobId`返却

想定Function名：

```text
stream-insight-dev-stream-metadata
```

実装・実行設定：

| 項目 | 方針 |
| --- | --- |
| Language | TypeScript |
| Runtime | Node.js 24.x |
| CDK Construct | `NodejsFunction` |
| Bundler | esbuild |
| Memory | 256 MB |
| Timeout | 60秒 |
| Reserved Concurrency | 1 |
| Log retention | 7日 |
| Log removal policy | DESTROY |

Reserved ConcurrencyはPoCで同時DB接続数を1本に抑えるため1とする。
複数配信の同時収集を対象にする段階で、Aurora接続数と合わせて再評価する。

YouTube Channel IDおよびVideo IDは外部IDとして扱う。
入力名は`youtubeChannelId`、`youtubeVideoId`、`youtubeLiveChatId`、
内部ID名は`channelId`、`streamId`、`collectionJobId`とする。
内部`BIGINT`はLambdaおよびStep FunctionsのJSONでは10進stringとして扱う。

同一外部IDが既に登録されている場合は既存レコードを利用し、
重複レコードを作成しない。

Stream Metadata LambdaはAuroraへの接続が必要となるためVPC内へ配置する。
YouTube API、S3およびSQSへは直接アクセスしない。
OperationごとのInput / Output、Transaction、状態遷移および更新規則は
`architecture.md`の4.4節を正とする。

---

### 6.3. Analyzer Lambda

役割：

- SQSメッセージ受信
- `batchId`による処理済み判定
- Raw Data生成
- S3への保存
- コメント分析
- Auroraへの分析結果保存
- 処理済み`batchId`の保存

想定Function名：

```text
stream-insight-analyzer
```

SQSメッセージに含まれる内部`streamId`を利用して、
対象配信の分析結果を保存する。

Standard SQSの重複配信に対応するため、
Auroraの`processed_comment_batches`テーブルで処理済み`batchId`を管理する。

分析結果の更新と処理済み`batchId`の登録は、
同一のAuroraトランザクションで実行する。

既に処理済みの`batchId`を受信した場合は、
分析結果を再更新せず正常終了する。

Raw DataのS3オブジェクトキーには`batchId`を利用し、
同一バッチの再処理時にも同じオブジェクトへ保存する。

Analyzer LambdaからRaw Data S3へのアクセスには、
S3 Gateway VPC Endpointを利用する。

SQS Event Source MappingではPartial Batch Responseを有効化し、
Lambdaへ渡された複数メッセージの一部が失敗した場合は、
失敗したメッセージのみを再試行対象とする。

コメント急増時や障害復旧時にSQSのバックログが増加しても、
Analyzer LambdaからAuroraへの接続が急増しないよう、以下を初期値として設定する。

```text
SQS Event Source Mapping Maximum Concurrency: 2
Analyzer Lambda Reserved Concurrency: 2
```

Event Source MappingのMaximum ConcurrencyとAnalyzer LambdaのReserved Concurrencyを同じ値にし、
SQS以外の経路から呼び出された場合もAnalyzer Lambda全体の同時実行数を2以下に制限する。

Analyzer Lambdaは1実行につきAuroraへの物理接続を最大1本だけ作成し、
処理の正常終了・異常終了にかかわらず実行終了前に接続を閉じる。
これにより、Analyzer Lambdaが同時に使用するAurora接続数を最大2本に制限する。

PoCでは追加費用を避けるためRDS Proxyは使用しない。
負荷試験で接続待ちや接続エラーが確認された場合、または同時実行数を増やす場合は、
Auroraのキャパシティ調整と合わせてRDS Proxyの導入を検討する。

Auroraへの接続が必要となるためVPC内へ配置する。

---

### 6.4. Analysis Finalizer Lambda

役割：

- `collection_job_batches`と`processed_comment_batches`の突合
- `collection_jobs.collectionStatus=COMPLETED`の前提条件確認
- 未処理バッチが残る場合のPENDING返却
- `stream_metrics.analysisStartAt`から終了時刻までのコメント0件区間の補完
- コメント速度および全体平均の再計算
- `stream_metrics.analysisEndAt`の`streams.endedAt`への固定
- `collection_jobs.analysisStatus`と`analysisFinalizedAt`の更新

想定Function名：

```text
stream-insight-analysis-finalizer
```

Step Functionsから配信終了後に呼び出す。
`collectionStatus=COMPLETED`、未処理バッチが0件、かつ`streams.endedAt`が保存済みの場合だけ、
分析結果と分析状態を一つのAuroraトランザクションで冪等に確定する。

`collectionStatus`がFAILEDまたはRUNNINGの場合は、0件区間の補完、
`analysisEndAt`の更新および`analysisStatus=COMPLETED`への更新を行わない。
収集失敗時はStream Metadata Lambdaが`analysisStatus=FAILED`を保存し、
Step FunctionsはAnalysis Finalizerを呼び出さずExecutionを失敗させる。
Finalizer自身のRetry上限到達時も、Step FunctionsのCatchから
Stream Metadata Lambdaの`MARK_ANALYSIS_FAILED`を別Taskとして再試行する。

Auroraへ接続するためVPC内へ配置し、Reserved Concurrencyは1とする。
1実行につき物理接続を最大1本とし、実行終了前に閉じる。

---

### 6.5. API Lambda

役割：

- API Gatewayからリクエストを受信
- Auroraからデータ取得
- REST APIレスポンス生成

想定Function名：

```text
stream-insight-api
```

Auroraへの接続が必要となるためVPC内へ配置する。

PoCではAPI LambdaにReserved Concurrencyを設定し、
同時実行数に上限を設ける。

初期値は以下を目安とする。

```text
Reserved Concurrency: 5
```

これによりAPI Gatewayへ大量のリクエストが送信された場合でも、
API LambdaからAuroraへ作成される同時接続およびLambda実行数を制限する。

値はPoCの負荷状況を確認しながら調整する。

---

## 7. AWS Step Functions

YouTube Live Chatの継続的な収集処理を管理するため、
Step Functions Standard Workflowを利用する。

想定State Machine名：

```text
stream-insight-dev-collection-workflow
```

### 7.1. 役割

- 配信メタデータ取得
- 配信メタデータ永続化
- 内部`streamId`の保持
- Data Collector Lambdaの繰り返し実行
- S3 Outboxへの保存、Auroraへの送信前登録、登録済みPayloadのSQS送信の順序制御
- 初回の正常な取得で確定した`observationStartedAt`の保持・永続化
- `nextPageToken`の保持
- ポーリング間隔の制御
- 配信終了判定
- 一時的なエラーのRetry
- コメント収集処理の終了制御
- 終了時のメタデータ再取得と、配信情報・収集状態の永続化

---

### 7.2. ワークフロー

概念的なState Machine：

```text
Start
  ↓
Get Stream Metadata
(Data Collector Lambda)
  ↓
streamStatus?
  ├── UPCOMING → Wait 30秒 → Get Stream Metadata（最大30分）
  ├── ENDED → Collection Jobを作成せず正常終了
  ├── LIVEかつLive Chat利用不可 → Fail
  └── LIVEかつ必須fieldあり → START_COLLECTION → internal streamId → Collect Comments
                                                        (Data Collector Lambda)
  ↓
Save Outbox Payload
(S3)
  ↓
REGISTER_BATCHES
(Stream Metadata Lambda)
  ↓
Send Registered Payload
(Data Collector Lambda → SQS)
  ↓
Checkpoint確定
  ↓
offlineAtあり？
  ├── No → Wait → Collect Comments → ...
  └── Yes ──────────────────────────────┐
                                       │
COLLECT_COMMENTSのLIVE_CHAT_ENDED Catch │
（pendingPageがない場合だけ）───────────┘
  ↓
Get Final Stream Metadata (Data Collector Lambda)
  ↓
STOP_COLLECTION (Stream Metadata Lambda)
  ↓
collectionStatus?
  ├── FAILED → analysisStatus=FAILED → Fail
  └── COMPLETED → analysisStatus=FINALIZING → 収集Workflow成功
```

本State Machineは`STOP_COLLECTION`までを担当する。
AnalyzerおよびAnalysis Finalizerは呼び出さず、Execution成功は収集完了だけを意味する。
分析完了待ち・確定は将来の別Workflowまたは親Workflowへ分離する。

Data Collector LambdaおよびStream Metadata Lambdaから返却された
以下の情報をState Machineの実行状態として保持する。

```text
streamId
collectionJobId
youtubeVideoId
youtubeLiveChatId
streamStartWaitStartedAt（開始待ち中のみ）
checkpoint
pendingPage
collectionStatus
analysisStatus
```

これによりLambdaの実行時間上限を超える長時間配信についても、
Lambdaを複数回呼び出すことで収集を継続できる。

初回のコメント取得要求では、Data Collectorが要求直前のUTC日時を候補値として保持する。
要求が正常終了した場合だけ`observationStartedAt`として採用し、
Stream Metadata Lambdaが`collection_jobs.observationStartedAt`と
`stream_metrics.analysisStartAt`を保存する。
`analysisStartAt`は`streams.startedAt`と`observationStartedAt`の遅い方とする。
取得コメントが0件の場合もこの保存処理を実行する。

`GET_STREAM_METADATA`が`UPCOMING`を返した場合は30秒間隔で再取得し、最初の取得から30分で
`STREAM_START_TIMEOUT`とする。`ENDED`はCollection Jobを作成せず正常終了する。
`LIVE`でも`startedAt`または`youtubeLiveChatId`がない場合は`LIVE_CHAT_UNAVAILABLE`で失敗する。
開始待ちの基準はStep Functionsが最初の取得前に一度だけ確定する`streamStartWaitStartedAt`とし、
YouTube APIの一時エラーRetryを含めて30分を超えた場合に終了する。Retryで基準時刻を更新しない。
`LIVE`応答も`START_COLLECTION`の直前にdeadlineを確認し、deadlineちょうどまたは超過後は
`STREAM_START_TIMEOUT`とする。これによりdeadline直前の30秒WaitやAPI Retryで期限を超えた場合も開始しない。

コメント取得の成功応答に`offlineAt`が含まれる場合も、Snapshot、Batch登録、SQS送信、
checkpoint確定を完了してから最終メタデータ取得へ進む。`liveChatEnded`エラーによる終了遷移は
未処理の`pendingPage`がない場合だけ許可する。最初のPage確定前、すなわちCheckpointの
`observationStartedAt`がNULLのまま`LIVE_CHAT_ENDED`となった場合は、Metrics未登録のため
COMPLETEDにせず`STOP_COLLECTION(FAILED)`へ進む。

---

### 7.3. Wait

Data Collector Lambdaから取得した`checkpoint.pollingIntervalMillis`を
`max(1, ceil(pollingIntervalMillis / 1000))`で秒へ切り上げて、
次回のLambda実行までWaitする。

0ms、1ms、999ms、1000msは1秒、1001msは2秒とする。

短時間にYouTube Data APIを過剰に呼び出さないようにする。

---

### 7.4. Retry

YouTube Data APIへのアクセスで一時的なエラーが発生した場合は、
Step FunctionsのRetry機能を利用する。

RetryではBackoffを設定する。

Outbox登録後のSQS送信が失敗した場合、または送信成功応答を受け取れなかった場合は、
登録済みの同じS3 Outbox Payloadを再送信する。
送信処理のRetryではYouTube Data APIを再取得しない。

`Sandbox.Timedout`とTaskの`States.Timeout`は、全Operationが同一Inputの再実行に耐えることを前提に、
2秒開始・2倍Backoff・最大2 retriesとする。`Lambda.ClientExecutionTimeoutException`は
Lambdaサービス例外のRetryに含める。Lambda実行timeout、Task timeout、Workflow全体timeoutは区別し、
Workflow全体timeoutはState内のRetry / Catchでは処理できない。

`START_COLLECTION`の一時障害または結果不明が通常Retry後も継続した場合は、固定済みの
`executionArn`、`collectionStartedAt`、Stream情報を変更せず、30秒Waitを挟む結果回収を最大2回行う。
既存Jobが同じExecutionに属すれば既存Contractが内部IDを返し、別Executionに属すれば
`STATE_CONFLICT`として回収しない。3回目の結果不明では`START_COLLECTION_OUTCOME_UNKNOWN`で失敗する。

収集TaskのRetry上限到達時はCatchで終了処理へ進み、
`collectionStatus=FAILED`と`analysisStatus=FAILED`を保存し、
Analysis Finalizerを呼び出さずState Machine Executionを失敗として終了させる。

終了時の最終メタデータ取得は初回を含め最大5回、30秒間隔のWaitで再試行する。
DB保存は初回を含め最大4回、2秒・4秒・8秒のBackoffで再試行する。
終了時の再試行・復旧手順は`architecture.md`の6.5節に従う。

---

### 7.5. 停止条件

以下のいずれかを検知した場合、コメント収集を停止して終了情報の永続化へ進む。

- YouTube Live配信終了
- Live Chat終了
- APIから継続取得不能であることを検知
- Retry上限到達

PoCではState Machine Executionを配信単位で作成する。

最終メタデータはVPC外のData Collectorが取得し、
VPC内のStream Metadata Lambdaが`streams`と`collection_jobs`を同一トランザクションで更新する。
Execution ARNと収集停止時刻を実行状態で保持し、再試行でも同じ終了要求を使用する。

実終了日時を取得・保存できない場合や収集失敗時は正常終了にせず、
可能な範囲で失敗状態を保存してFailへ遷移する。

### 7.6. 実装方式・実行上限・監視

- State Machine全体はJSONPathとし、時刻、deadline、polling秒数、試行回数を計算するStateだけJSONataを使用する
- Lambdaは`payloadResponseOnly=true`の同期Request/Responseで呼び出し、成功OutputをOperation Contractの形で保持する
- Workflow timeoutは24時間（86,400秒）とする
- Step Functions専用Log Groupは保持7日、`ERROR`、`includeExecutionData=false`とする
- `ExecutionsFailed`、`ExecutionsTimedOut`、`ExecutionThrottled` Alarmを作成し、PoCでは通知Actionを設定しない
- 実行RoleはData Collector / Stream Metadata LambdaのInvokeとStep Functions Logs配信だけを許可し、S3、SQS、SSM、Aurora、Secrets Managerへ直接アクセスさせない

Initialize後のStateは開始Input全体をmergeせず、`youtubeVideoId`とWorkflow内部fieldだけを新しいObjectへ格納する。
ただし、Step FunctionsのExecution開始Input自体は履歴に保存されるため、将来の起動APIでも
未知fieldを拒否し、API Key、コメント本文その他の機密情報を渡さない入力検証を必須とする。

Data Collectorの`DataCollectorError.name`とStream Metadataの`StreamMetadataError.name`には
各エラー分類文字列を設定し、直接Lambda統合の`Retry` / `Catch`は同じ文字列を`ErrorEquals`に使用する。
Synthesized ASLが最適化Lambda統合ではなくLambda Function ARNを`Resource`に使用することは
CDK assertionで確認する。実Executionでcustom error nameが同じ文字列として伝播することは
AWS環境での結合テスト待ちであり、デプロイ前に一時エラーと恒久エラーを各1件以上発生させて確認する。

StateにはS3 Object key、hash、token、timestamp、count、Batch Descriptorだけを保持し、
コメント本文、Snapshot本文、SQS MessageBody、YouTube API response全体を含めない。
Task / State / ExecutionのUTF-8 256 KiB上限に対し、現行YouTube APIの既定ページ上限を想定した
500 Batch Descriptor、最大想定page token、Stream Metadata、登録結果およびCatch後のError / Causeを含む
境界fixtureで確認する。外部tokenの長さに絶対上限がないため、これは現行APIでの最大想定値であり、
あらゆる入力で256 KiB未満となる保証ではない。

Standard Workflowは1 Executionあたり25,000 history eventが上限である。
Retryなしでも収集1ループを約23 eventと見積もるため、最小1秒Waitでは約1,086ループ、
待機時間だけなら約18分で上限へ近づく。Lambda実行時間を含めても24時間より先に到達し得るため、
長時間配信のcontinue-as-new相当の引継ぎは別Issueで設計する。

State Machine全体のtimeoutはState内Catchの対象外であり、`STOP_COLLECTION`を呼べず
DBがRUNNINGのまま残る可能性がある。AlarmとExecution historyから検知し、
同じExecution ARNと保存済み状態を使って`STOP_COLLECTION(FAILED)`を手動で再実行する。
DB保存自体に失敗した場合はCloudWatch Alarmの状態を運用者が確認し、終了処理専用の実行で補完する。
PoCでは通知Actionを設定しないため、自動通知は別Issueで扱う。

---

## 8. Amazon SQS

Data Collector LambdaとAnalyzer Lambdaの間にSQSを配置する。

Queue名：

```text
stream-insight-comment-queue
```

初期設定値：

| 項目 | 設定値 | 確定状態 |
| --- | ---: | --- |
| Queue type | Standard | 確定 |
| Message retention | 4日 | 確定 |
| Server-side encryption | SSE-SQS | 確定 |
| Visibility timeout | 360秒 | 暫定 |
| Maximum message body | 921,600 bytes | 確定 |
| Redrive `maxReceiveCount` | 5 | 暫定 |

Visibility timeout 360秒はAnalyzer Lambda timeout 60秒の6倍を前提とする。
Analyzer実装Issueで実際のtimeoutとBatch windowを確定した後、timeoutの6倍以上に
Batch windowを加えた値となることを再確認する。`maxReceiveCount=5`もAnalyzerの
エラー分類、平均処理時間およびDB Retry方針を確認して最終決定する。

用途：

- データ収集処理と分析処理の疎結合
- コメント急増時のバッファリング
- Lambda障害時のリトライ
- Analyzer Lambdaへのイベント通知

PoCでは複数コメントを1つのSQSメッセージとして送信する。

Data Collectorは原則として`SendMessage`で1 messageずつ送信する。
将来`SendMessageBatch`を使用する場合、最大10件という件数制約だけでなく、
各messageと1 request内の全MessageBody合計がともに1,048,576 bytes以下であることを検証する。
900 KiB級messageを含むrequestは実質1件ずつ送信する。

SQSメッセージには対象配信を識別する内部`streamId`と、
コメントバッチを一意に識別する`batchId`を含める。

Standard Queueでは同じメッセージが複数回配信される可能性があるため、
Analyzer Lambda側で`batchId`を利用した冪等性制御を行う。

各メッセージは、S3 OutboxへのPayload保存と`collection_job_batches`への登録が
完了した後にだけ送信する。

Analyzer LambdaのEvent Source Mappingでは
Partial Batch Responseを有効化し、`BatchSize=1`とする。
900 KiBのMessageBodyを許容するため、Lambda invoke payload内で複数の大容量messageを束ねない。

同Event Source MappingのMaximum Concurrencyは2、
Analyzer LambdaのReserved Concurrencyも2に設定する。
Reserved Concurrencyは、同Lambdaに設定されたすべてのEvent Source Mappingの
Maximum Concurrency合計以上とする。

---

### 8.1. Dead Letter Queue

処理に失敗したメッセージを保存するため、
Dead Letter Queueを作成する。

```text
stream-insight-comment-dlq
```

一定回数処理に失敗したメッセージをDLQへ移動する。
DLQのMessage retentionは14日、Server-side encryptionはSSE-SQSとする。
Standard Queueでは元のenqueue timestampを基準に期限切れとなるため、
DLQ retentionはSource Queueの4日より長く設定する。

---

## 9. Raw Data S3

コメント原データを保存するS3 Bucketを作成する。

例：

```text
stream-insight-raw-<account-id>
```

想定構成：

```text
outbox/
└── youtube/collection-jobs/<collection-job-id>/
    ├── pages/<page-id>.json
    └── batches/<batch-id>.json

raw/
└── youtube/streams/<stream-id>/batches/<batch-id>.jsonl
```

`pages/`にはYouTube APIの取得結果をBatch生成前にPage Snapshotとして条件付き書き込みで保存する。
同じrequest identityのSnapshotが存在する場合は、既存objectの内容とidentityを検証し、
最初に保存されたSnapshotを再利用する。

`batches/`にはData Collector LambdaがSQS送信前のPayloadを条件付き書き込みで保存する。
同じキーが既に存在する場合はPayload SHA-256が一致するときだけ再利用し、
異なる場合は上書きせず失敗させる。

S3オブジェクトキーには`batchId`を利用する。

同一SQSメッセージが再処理された場合でも同一キーへ保存することで、
Raw Dataの重複オブジェクト生成を防止する。

---

### 9.1. Lifecycle

YouTube APIから取得したRaw Dataは、
Stream Insightのデータ保持方針に従い、
7暦日を超えて保存しない。

S3 Lifecycle Ruleを設定し、
7日経過後に自動削除する。

コメント本文を含む`outbox/`にも同じ7日保持のLifecycle Ruleを設定する。

```text
Raw Data
   ↓
S3 Standard
   ↓
7日
   ↓
Delete
```

Raw DataについてはGlacier等への長期アーカイブは行わない。

---

### 9.2. Public Access

Raw Data Bucketは非公開とする。

以下を有効にする。

```text
Block Public Access: ON
```

アクセスはIAM Roleを付与されたLambda等に限定する。

VPC外のData Collector Lambdaには`outbox/`に対するPutObject / GetObjectを許可する。
未作成ObjectのGetObjectを404として判別するためBucket ARNへのListBucketも許可するが、
`s3:prefix=outbox/*`条件でOutbox以外の一覧取得を禁止する。

Analyzer LambdaからRaw Data Bucketへのアクセスは、
S3 Gateway VPC Endpoint経由とする。

Endpoint PolicyおよびBucket Policyによって、
必要なRaw Data Bucketへのアクセスのみを許可する。

---

## 10. Aurora Serverless v2

分析結果およびアプリケーションデータを保存する。

Database Engine：

```text
PostgreSQL
```

保存対象：

- channels
- streams
- stream_metrics
- comment_timeline
- comment_length_distribution
- frequent_words
- collection_jobs
- collection_job_batches
- processed_comment_batches
- processed_comments

コメント原データは保存しない。

YouTube Channel IDおよびVideo IDを外部IDとして保持し、
内部`channelId`および`streamId`はAurora側で採番する。

`processed_comment_batches`では、
Standard SQSによる重複配信に対応するため処理済み`batchId`を管理する。

`batchId`には一意制約を設定し、
分析結果の更新と処理済み`batchId`の登録を
同一トランザクションで実行する。

Data Collectorの再実行時は、`data-model.md`の7.1節に従い同じ送信内容から同じ`batchId`を生成する。
再取得時にバッチ構成が変わった場合は、`processed_comments`の`(streamId, commentId)`一意制約で重複を排除する。
新規コメントの処理済み登録と分析結果更新も同一トランザクションで実行する。

`collection_job_batches`にはSQS送信前に`batchId`、Outboxオブジェクトキーおよび
Payload SHA-256を登録する。Stream Metadata Lambdaでの登録Commit後にだけSQS送信を開始する。

`collection_jobs.observationStartedAt`には初回の正常なコメント取得要求の開始日時を保存し、
`stream_metrics.analysisStartAt`には`streams.startedAt`と`observationStartedAt`の遅い方を設定する。
タイムラインの0件区間補完と平均コメント速度の分母はこの時刻以降に限定し、
`streams.startedAt`から`analysisStartAt`までの未観測期間は0件として扱わない。

`nextPageToken`等のLambda間の継続処理状態については、
Step Functionsの実行状態で管理するため、
Auroraへの保存を収集継続の必須条件とはしない。

`collection_jobs`は収集結果・状態等のアプリケーションデータや
運用上必要な履歴の保存に利用する。

---

### 10.1. ネットワーク

AuroraはPrivate Subnetへ配置する。

Public Accessは許可しない。

```text
Public Access: Disabled
```

Security Groupによって、
Stream Metadata Lambda、Analyzer Lambda、Analysis Finalizer LambdaおよびAPI Lambdaからのアクセスのみ許可する。

Stream Metadata Lambdaは既存VPCのPrivate Isolated Subnetへ配置し、
NetworkStackの既存Application Security Groupを使用する。Aurora Security Groupには
CIDRではなくApplication Security GroupをsourceとするTCP 5432のIngressだけを追加する。
新しいApplication Security Group、NAT Gateway、Interface VPC EndpointおよびRDS Proxyは追加しない。

Aurora Security Group自体をStack間公開する必要はなく、公開済み`DatabaseCluster`の
`connections`から許可を設定する。共有Application Security Groupの既存Outbound既定値は
本Issueで変更せず、他Application Lambdaの将来通信へ影響する作り直しを行わない。

---

### 10.2. 認証・接続

Aurora PostgreSQLではIAM DB認証を有効化する。

アプリケーション実行時に接続するLambdaごとに、以下のDBユーザーを使用する。
これらのユーザー作成、`rds_iam`付与、Table / Sequence権限および
実行Roleへの`rds-db:connect`付与はIssue #11では行わず、
後続の各Application Lambda実装Issueで接続方式と合わせて設計・実装する。

| Lambda                    | DBユーザー               | DB権限                                                                                                                        |
| ------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| Stream Metadata Lambda    | `stream_metadata_user`   | 4 Operationに必要な対象TableのSELECT / INSERT / UPDATE、およびIdentity SequenceのUSAGE |
| Analyzer Lambda           | `analyzer_user`          | 分析結果・処理済み管理テーブルへの必要なSELECT / INSERT / UPDATE、およびSequenceのUSAGE                                    |
| Analysis Finalizer Lambda | `analysis_finalizer_user` | 送信・処理済みバッチのSELECT、分析結果・`collection_jobs`への必要なSELECT / INSERT / UPDATE                               |
| API Lambda                | `api_readonly_user`      | APIが参照するテーブルへのSELECTのみ                                                                                           |

各ユーザーには、後続IssueでPostgreSQLの`rds_iam`ロールを付与する。
アプリケーションLambdaへ管理者権限、DDL権限、他コンポーネント用テーブルへの不要な権限を付与しない。

後続Issueでは、各Lambdaの実行Roleに自身のDBユーザーだけを対象とする
`rds-db:connect`を許可する。

```text
arn:aws:rds-db:<region>:<account-id>:dbuser:<cluster-resource-id>/<db-user-name>
```

IAM PolicyのリソースにはCluster ARNではなく、
Aurora DB Cluster Resource IDとDBユーザー名を使用する。
ワイルドカードのDBユーザー指定は行わない。

Lambdaは接続を新規作成する直前にAWS SDKでIAM認証トークンを生成し、
そのトークンをPostgreSQLのパスワードとして使用する。
トークンの有効期間は15分であり、環境変数、ログ、Secrets Manager、Parameter Storeには保存しない。
失敗時のログにもトークンおよび接続文字列を出力しない。

IAM認証トークンの生成は署名処理であり、RDS APIへの通信を必要としない。
Lambda実行環境に提供される実行Roleの一時認証情報を使用するため、
現在の構成ではSecrets Manager、RDS APIおよびSTSへの実行時通信を行わない。
アプリケーションLambda用のNAT GatewayおよびInterface VPC Endpointは不要とする。
将来、別RoleのAssumeRoleや外部Credential Providerを採用する場合は、STS等への通信経路を再評価する。

DB接続ではTLSを必須とし、AWSが提供するRDS CA bundleで証明書とホスト名を検証する。
証明書検証を無効化しない。
以下はシークレットではない接続設定としてLambda環境変数へ設定する。

```text
DB_HOST=<Aurora cluster endpoint>
DB_PORT=5432
DB_NAME=stream_insight
DB_USER=<LambdaごとのDBユーザー>
```

RegionにはLambdaが予約環境変数として提供する`AWS_REGION`を使用する。
CDKから`AWS_REGION`を独自設定しない。

認証トークンはDBホスト名・ポート・ユーザー名・Regionに対して生成し、
接続設定と同じ値を使用する。
新しい物理接続ごとに新しいトークンを生成する。
既存接続の再利用は可能だが、期限切れトークンを新規接続へ再利用しない。
接続プールには上限を設定し、Lambdaの同時実行数と合わせてAuroraの最大接続数を超えないようにする。
Stream Metadata LambdaではPoC中の接続管理を単純化するため、接続プールを使用せず、
1 invocationにつき1本の物理接続を作成して処理終了前に閉じる。
Analyzer Lambdaでは接続プールを使用せず、1実行あたりの物理接続を1本に限定して実行終了前に閉じる。
Analysis Finalizer Lambdaも1実行あたりの物理接続を1本に限定して実行終了前に閉じる。

Security Groupは、Stream Metadata Lambda、Analyzer Lambda、Analysis Finalizer LambdaおよびAPI Lambdaから
AuroraのTCP 5432への通信だけを許可する。
AuroraはPublic Accessを無効化し、インターネットからの接続を許可しない。

#### 10.2.1. Stream Metadata LambdaのDB Client / TLS

Stream Metadata LambdaはNode.jsの`pg`と`@aws-sdk/rds-signer`を使用する。
接続を新規作成する直前にSignerでIAM認証トークンを生成し、`pg`のpasswordとして渡す。
RDS CA bundleをLambda assetへ同梱し、TLS設定は`rejectUnauthorized: true`として
CAおよびAurora cluster endpointのホスト名を検証する。証明書検証を無効化しない。

1 invocationの接続処理は次の順序とする。

```text
IAM認証トークン生成
  ↓
Aurora Writerへ接続
  ↓
BEGIN
  ↓
OperationのDB処理
  ↓
COMMIT または ROLLBACK
  ↓
接続をclose
```

Lambda timeoutは60秒、`connectionTimeoutMillis`は10秒、`query_timeout`および
PostgreSQL `statement_timeout`は10秒を初期値とする。無制限待機は許可しない。
各DB処理前にLambda残り時間を確認し、query timeoutに加えてRollbackとclose用の5秒を
確保できない場合は新しい処理を開始しない。

Aurora Auto-pauseからの復帰等、Transaction開始前の一時的な接続失敗だけを、初回を含む最大3回の接続試行で扱う。
再試行間隔は上限1秒、2秒のfull jitterとし、各接続試行で新しいIAM認証トークンを生成する。
残り時間を確保できない場合は上限前でも再試行しない。認証拒否、入力不正、権限不足、
SQL構文エラーおよびConstraint違反は接続再試行の対象としない。

Transaction開始後の失敗ではRollbackし、Operation全体を失敗させる。
Commit要求後に応答を確認できない場合は結果不明としてRollbackせず接続を破棄し、
再試行可能な分類でエラーを返す。同じ入力の再実行はOperationごとの一意制約と状態遷移条件で収束させる。
Rollback失敗時は元のエラー分類を保持してRollback失敗を安全な付加情報として記録し、接続を再利用しない。

エラーは少なくとも次の分類を持つ。Lambdaは失敗時にplain JSONの成功値を返さず例外とし、
将来のStep FunctionsがRetry / Catchを設定できる安定した分類名を使用する。

| 分類 | Retry方針 | 例 |
| --- | --- | --- |
| `VALIDATION` | Retryしない | 必須項目不足、形式不正、未知の項目 |
| `STATE_CONFLICT` | Retryしない | ID対応不一致、許可されない状態遷移、Batch内容不一致 |
| `DB_AUTHENTICATION` | Retryしない | PostgreSQL接続時に認証失敗として観測したSQLSTATE `28P01`、`28000` |
| `DB_AUTHORIZATION` | Retryしない | DB接続成功後、SQL実行時の権限不足として観測したSQLSTATE `42501` |
| `DB_CONSTRAINT` | Retryしない | CHECK / FK等の入力・状態起因違反 |
| `DB_CONNECTION_TRANSIENT` | Retry可能 | Aurora復帰中、一時的な接続切断 |
| `DB_TRANSACTION_TRANSIENT` | Retry可能 | deadlock、serialization failure |
| `COMMIT_OUTCOME_UNKNOWN` | 同じ入力でRetry | Commit応答を確認できない |
| `TIME_BUDGET` | 呼び出し元でRetry可能 | 安全に処理・Rollbackできる残り時間不足 |

エラー分類はApplicationから観測できたSQLSTATEと、接続フェーズまたはSQL実行フェーズに基づいて行う。
IAM DB Authenticationの接続拒否では、`rds-db:connect`不足、IAM token不正、`rds_iam`不足、
DB user設定不正等の根本原因をSQLSTATEだけから常に区別できるとは限らない。
接続フェーズで`28P01`または`28000`を観測した場合は根本原因を推測せず`DB_AUTHENTICATION`、
接続成功後のSQL実行フェーズで`42501`を観測した場合は`DB_AUTHORIZATION`へ分類する。
ログでも観測できないAWS側の根本原因を断定しない。

#### 10.2.2. Stream Metadata LambdaのDB User / 権限

専用login roleとして`stream_metadata_user`を使用し、PostgreSQLの`rds_iam`を付与する。
Application runtimeは管理者Secretを取得せず、DB userも作成しない。

`stream_metadata_user`は既存Migration基盤の新しいVersion
`002_stream_metadata_user`で作成し、既存`001_initial_schema`は変更しない。
同じVersionで以下の最小権限を付与する。

| Object | 権限 |
| --- | --- |
| Database `stream_insight` | `CONNECT` |
| Schema `public` | `USAGE` |
| `channels` | `SELECT`, `INSERT`, `UPDATE` |
| `streams` | `SELECT`, `INSERT`, `UPDATE` |
| `stream_metrics` | `SELECT`, `INSERT` |
| `collection_jobs` | `SELECT`, `INSERT`, `UPDATE` |
| `collection_job_batches` | `SELECT`, `INSERT` |
| `channels_id_seq` | `USAGE` |
| `streams_id_seq` | `USAGE` |
| `collection_jobs_id_seq` | `USAGE` |

`DELETE`、`TRUNCATE`、schema `CREATE`、DDL、Table / Sequence所有権、他Tableの権限および
grant optionは付与しない。`stream_metrics`と`collection_job_batches`は既存行を上書きせず、
一致確認だけを行うためUPDATEを付与しない。

現行MigrationはTable / SequenceをPUBLICへGRANTしておらず、PostgreSQL既定でもこれらへの
PUBLIC権限はない。Issue #13では対象Table / Sequenceへの不要なPUBLIC GRANTを追加せず、
DatabaseやSchema全体への広範なREVOKE、`ALTER DEFAULT PRIVILEGES`も行わない。
他Application LambdaやMigrationへの副作用を避け、必要な権限を専用userへ直接GRANTする。

### 10.3. DBスキーマ適用・DBユーザー責務

Aurora Serverless v2ではRDS Data APIを有効化する。

Auroraの管理者パスワードはCDKで自動生成し、
Auroraが管理するSecrets Manager Secretとして保存する。
Secret名は以下を基本とする。

```text
stream-insight/dev/aurora/admin
```

管理者SecretはアプリケーションLambdaへ付与しない。
VPC外のMigration Lambdaだけが、RDS Data API実行時の`secretArn`として使用する。

#### 10.3.1. Migration Lambda

Migration LambdaはBackendStackで管理し、VPC外へ配置する。
Database Nameは`stream_insight`とし、AuroraへのSQL実行にはHTTPSのRDS Data APIを使用する。
AuroraへTCP 5432で直接接続せず、PostgreSQL Driver、VPC attachment、SubnetおよびSecurity Groupを使用しない。

実装言語およびPackaging方式は以下とする。

| 項目 | 方針 |
| --- | --- |
| Language | TypeScript |
| Runtime | Node.js 24.x |
| SDK | AWS SDK for JavaScript v3、`@aws-sdk/client-rds-data` |
| CDK Construct | `NodejsFunction` |
| Bundler | esbuild |
| SQL | Lambda assetへ同梱 |
| Memory | 256 MB |
| Timeout | 5分 |
| Reserved Concurrency | 1 |

Reserved Concurrencyだけを排他制御の唯一の保証とはせず、
`schema_migrations.version`のPrimary KeyおよびTransaction-level Advisory Lockと組み合わせる。

#### 10.3.2. 実行方式

Migration LambdaをService TokenとするLambda-backed CDK Custom Resourceを使用する。

- Create時はMigrationを実行する
- Update時はMigration bundleが変更された場合に実行する
- Delete時はDB Objectを削除せずno-opで成功を返す
- Migration失敗時はStack Deploymentを失敗させる
- `cdk synth`ではMigrationを実行しない

Migration成功後にアプリケーションLambdaを利用可能とする依存関係をCDKで設定する。
Stream Metadata Lambdaは`DatabaseMigration` Custom Resourceへ明示的なCloudFormation dependencyを持たせ、
新しい`002_stream_metadata_user`を含むMigration成功後にLambda resourceを作成・更新する。

Lambda resourceの作成はDB接続を発生させず、Lambda invokeとは別である。
Issue #13ではStep Functionsを作成しないため、実際のinvoke順序は将来のState Machineで
`START_COLLECTION`等のTask順として定義する。Stackのdeploy中に既存Aliasや別の呼び出し元から
invokeする運用を追加する場合は、Migration完了後の切替手順を別途設計する。

#### 10.3.3. Version SQL

Migrationは複数Version方式とする。

```text
migrations/
├── 001_initial_schema/
│   ├── 001_xxx.sql
│   └── 002_xxx.sql
└── 002_add_xxx/
    └── 001_xxx.sql
```

- 1 Migration Versionを1 Transactionで適用する
- 1 SQL Fileを1 Data API Statementとして実行する
- Version内のSQLはファイル名順に実行する
- Versionは数値昇順で適用する
- 適用済みVersionはskipする
- 適用済みVersionのChecksum一致を確認する
- Checksum不一致はdriftとして失敗させる
- Version適用成功後、同じTransaction内で`schema_migrations`へ履歴を登録する
- SQL失敗時はTransactionをRollbackする
- Application Table等のDDLには原則として`IF NOT EXISTS`を付けない
- `schema_migrations`のbootstrapに限り`IF NOT EXISTS`を使用できる

RDS Data APIは一度の`ExecuteStatement`で複数SQL文を実行しない。
SQL Fileを`;`で単純分割する方式は、String Literal、Comment、Dollar Quoteおよび
PostgreSQL Function等を正しく扱えないため採用しない。
今回のMigration DDLでは`BatchExecuteStatement`を使用しない。

初期Migrationでは`data-model.md`に定義する以下の10 Application Tableをすべて作成する。

- `channels`
- `streams`
- `stream_metrics`
- `comment_timeline`
- `comment_length_distribution`
- `frequent_words`
- `collection_jobs`
- `collection_job_batches`
- `processed_comment_batches`
- `processed_comments`

これらに加え、Migration管理用の`schema_migrations`を利用する。

#### 10.3.4. Transaction

1 Migration Versionを1 Transactionとし、概念的に以下の順序で処理する。

```text
schema_migrations bootstrap
  ↓
適用済みVersion取得 / Checksum確認
  ↓
BeginTransaction
  ↓
Transaction-level Advisory Lock取得
  ↓
Lock取得後にVersion履歴を再確認
  ↓
Version内SQLをファイル順にExecuteStatement
  ↓
schema_migrationsへ履歴INSERT
  ↓
CommitTransaction
```

途中で失敗した場合は`RollbackTransaction`を実行する。

#### 10.3.5. Advisory Lock

Migrationの同時実行制御にはSession-level LockではなくTransaction-level Advisory Lockを使用する。
実装では`pg_try_advisory_xact_lock`を使用し、取得できなかった場合は短いBackoff後に
対象VersionのTransaction全体を再試行する。
LockはTransactionのCommitまたはRollbackによって自動的に解放される。

固定Lock Keyは以下とする。

```text
760466283874603037
```

この値は単なるマジックナンバーではなく、以下の名前空間文字列のSHA-256先頭64 bitから導出した値である。

```text
stream-insight:stream_insight:schema-migration:v1
```

#### 10.3.6. RDS Data API / IAM

Migration Lambdaは以下のRDS Data API操作だけを使用する。

- `BeginTransaction`
- `ExecuteStatement`
- `CommitTransaction`
- `RollbackTransaction`

実行Roleには以下の最小権限を設定する。

| Action | Resource |
| --- | --- |
| `rds-data:BeginTransaction` | 対象Aurora Cluster ARN |
| `rds-data:ExecuteStatement` | 対象Aurora Cluster ARN |
| `rds-data:CommitTransaction` | 対象Aurora Cluster ARN |
| `rds-data:RollbackTransaction` | 対象Aurora Cluster ARN |
| `secretsmanager:GetSecretValue` | 対象Aurora管理者Secret ARN |

以下は付与しない。

- `rds-data:BatchExecuteStatement`
- `rds-db:connect`
- Resource `*`
- Migration用途の追加KMS権限（現状はCustomer Managed KMS Keyを使用しないため）

`grantDataApiAccess()`等によって不要なActionが追加される場合は使用せず、
明示的なPolicy Statementによって最小権限化する。

#### 10.3.7. Network

Migration LambdaはVPC外からHTTPSでRDS Data APIを呼び出す。
このMigration方式のために以下を追加しない。

- VPC attachment
- Subnet
- Security Group
- Aurora Security GroupへのIngress Rule
- NAT Gateway
- Internet Gateway
- Secrets Manager Interface VPC Endpoint
- RDS Data API Interface VPC Endpoint
- PostgreSQL TCP 5432接続

#### 10.3.8. Aurora Auto-pause / Retry

Aurora Serverless v2は最小0 ACU、Auto-pause 300秒であるため、
Migration開始時にWriterがPauseしている可能性がある。

- Transaction開始前に`SELECT 1`等のPreflightを実行する
- `DatabaseResumingException`等の一時的エラーだけをRetryする
- Exponential BackoffとJitterを使用し、Retry上限を設定する
- SQL Syntax Error、AccessDenied、InvalidSecretおよびChecksum不一致等の非一時エラーはRetryしない

具体的なRetry回数および待機時間は、Lambda Timeout 5分の範囲内で実装時に確定する。

#### 10.3.9. Logging

Migration Lambda用Log GroupはCDKで明示的に作成し、保持期間7日、Removal PolicyはDESTROYとする。

ログへ以下を出力する。

- Migration開始
- 未適用Version
- 対象VersionとChecksum
- Version開始・成功・所要時間
- Rollback成否
- Migration完了
- Error種別
- AWS Request ID

以下はログへ出力しない。

- Secret内容
- DB Password
- Token
- 接続文字列
- SQL全文
- Custom Resource Response URL
- Raw Comment Data

#### 10.3.10. Application DBユーザーの責務

Issue #11の初期MigrationではApplication DBユーザーを作成しない。

- `stream_metadata_user`、`analyzer_user`、`analysis_finalizer_user`および`api_readonly_user`を作成しない
- `rds_iam`を付与しない
- Application Lambda用のTable / Sequence権限をGRANTしない
- Application Lambda用の`rds-db:connect` Policyを設定しない

これらは後続の各Application Lambda実装Issueで、必要な権限および接続方式と合わせて設計・実装する。
将来、DBユーザー作成をVersion Migrationで管理することは妨げないが、Issue #11のスコープ外とする。

Issue #13では`stream_metadata_user`を新しいVersion `002_stream_metadata_user`で管理する。
ユーザー作成、`rds_iam`および対象Objectへの最小権限を同じVersionで適用し、
適用済みの`001_initial_schema`は変更しない。Analyzer、Analysis FinalizerおよびAPI用userは
引き続き各Application Lambda実装Issueの対象とする。

Data APIを利用できるAurora PostgreSQLのEngine VersionをCDKで明示し、
デプロイ対象Regionで利用可能であることを事前に確認する。

管理者Secretの自動ローテーションはPoCでは必須としない。
ローテーションを追加する場合は、利用する方式に応じて必要な通信経路を別途設計する。

---

### 10.4. キャパシティ

PoCでは可能な限り小さいキャパシティ設定から開始する。

実際の最小・最大ACUについては、
実装時のAurora Serverless v2仕様を確認したうえで決定する。

デプロイ後に`SHOW max_connections`でAuroraの最大接続数を確認し、
各Lambdaの同時実行上限と1実行あたりの最大接続数から接続数の上限を見積もる。
通常時だけでなくSQSバックログ処理時にも、管理・保守用の接続余力を残す。

PoCではAnalyzer Lambdaの最大接続数を2本から開始し、
CloudWatchでAuroraの接続数、接続エラー、SQSのバックログを監視する。
接続余力が不足する場合は、Analyzer Lambdaの同時実行数を引き下げるか、
Auroraのキャパシティを引き上げる。

---

## 11. API Gateway

REST APIをAPI Gatewayで公開する。

想定API：

```text
GET /streams
GET /streams/{streamId}
GET /streams/{streamId}/metrics
GET /streams/{streamId}/timeline
GET /streams/{streamId}/length-distribution
GET /streams/{streamId}/frequent-words
```

API GatewayはCloudFrontのAPI Originとして設定する。

CloudFrontでは`/api/*`をAPI Gatewayへルーティングする。

12.2節のCloudFront FunctionでURI先頭の`/api`を除去し、
Origin Path `/dev`を付与してAPI Gatewayの`dev` Stageへ転送する。

ブラウザからはCloudFront経由でAPIへアクセスする。

PoCではユーザー認証・認可を導入しない。

そのためAPI Gateway自体は公開Read Only APIとして扱い、
想定外の大量アクセスを抑制するためStage/Method Throttlingを設定する。

PoCの初期値は以下を目安とする。

```text
Rate Limit: 5 requests/second
Burst Limit: 10 requests
```

すべてのGET APIを対象とし、
PoCの利用状況を確認しながら調整する。

制限を超えたリクエストについては、
API Gatewayから`429 Too Many Requests`を返す。

CloudFrontを迂回してAPI Gatewayの直接URLへアクセスされた場合も、
同じThrottlingを適用する。

詳細は`api.md`に定義する。

---

## 12. Frontend

Next.jsを静的サイトとして出力し、
S3へ配置する。

```text
Next.js
   ↓
Static Export
   ↓
S3
   ↓
CloudFront
```

ブラウザからAPIへアクセスする場合も同じCloudFront Distributionを利用する。

```text
Browser
   ↓
CloudFront
   ├── /*       → Frontend S3
   └── /api/*   → API Gateway
```

---

### 12.1. Frontend S3

Frontend専用Bucketを作成する。

例：

```text
stream-insight-web-<account-id>
```

Bucket自体はPublicにしない。

CloudFront経由のみでアクセスできる構成とする。

Frontend S3ではBlock Public Accessをすべて有効にし、ACLによる公開を許可しない。
CloudFrontからはS3 Website EndpointではなくS3 REST Originを使用し、
Origin Access Control（OAC）による署名付きリクエストだけを受け付ける。

Bucket PolicyではCloudFrontサービスプリンシパルに`GetObject`だけを許可し、
`AWS:SourceArn`をこのFrontend用CloudFront DistributionのARNに限定する。

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "AllowCloudFrontDistributionRead",
      "Effect": "Allow",
      "Principal": {
        "Service": "cloudfront.amazonaws.com"
      },
      "Action": "s3:GetObject",
      "Resource": "arn:aws:s3:::stream-insight-web-<account-id>/*",
      "Condition": {
        "StringEquals": {
          "AWS:SourceArn": "arn:aws:cloudfront::<account-id>:distribution/<distribution-id>"
        }
      }
    }
  ]
}
```

Frontend Bucketへの匿名アクセス、他のCloudFront Distributionからのアクセス、
およびCloudFrontを経由しないオブジェクト取得は許可しない。

---

### 12.2. CloudFront

CloudFrontには以下の2つのOriginを設定する。

```text
Frontend S3
API Gateway
```

Cache Behaviorは以下を基本とする。

| Path Pattern  | Origin      | 用途                  |
| ------------- | ----------- | --------------------- |
| Default (`*`) | Frontend S3 | Next.js静的コンテンツ |
| `/api/*`      | API Gateway | REST API              |

`/api/*`についてはGETリクエストをAPI Gatewayへ転送する。

PoCのAPIはRead Onlyであるため、
API用Behaviorで許可するHTTPメソッドはGETおよび必要なHEADに限定する。

APIレスポンスについては、
PoCでは分析結果の更新を速やかに反映できるよう、
原則としてCloudFrontキャッシュを無効化する。

### 12.2.1. Frontend S3 Origin Access Control

Frontend S3 OriginにはCloudFront OACを関連付け、以下を設定する。

| 設定項目 | 値 |
| --- | --- |
| Origin Type | `s3` |
| Signing Behavior | `always` |
| Signing Protocol | `sigv4` |

OACはDefault BehaviorのFrontend S3 Originだけに関連付ける。
API Gateway Originには関連付けない。

### 12.2.2. APIパス変換とOrigin設定

CloudFrontのCache BehaviorはURIを書き換えないため、
`/api/*` Cache Behaviorのviewer-requestイベントに
APIパス変換用CloudFront Functionを関連付ける。

FunctionはURI先頭の`/api/`を`/`へ一度だけ置換し、
残りのパスおよびクエリ文字列を変更しない。
Default BehaviorにはこのFunctionを関連付けない。

```javascript
function handler(event) {
  var request = event.request;
  if (request.uri.indexOf("/api/") === 0) {
    request.uri = request.uri.substring(4);
  }
  return request;
}
```

URI変換後も選択済みのCache BehaviorおよびAPI Gateway Originは変わらない。
API Gatewayのリソースパスは`/streams`以下の既存定義を維持する。

PoCでは以下の設定とする。

| 設定項目                   | 値                                            |
| -------------------------- | --------------------------------------------- |
| API Gateway REST API Stage | `dev`                                         |
| API Gateway Origin Domain  | `<api-id>.execute-api.<region>.amazonaws.com` |
| Origin Protocol Policy     | HTTPS Only                                    |
| Origin Path                | `/dev`                                        |
| Function関連付け           | `/api/*` Behaviorのviewer-request             |
| Cache Policy               | `CachingDisabled`                             |
| Origin Request Policy      | `AllViewerExceptHostHeader`                   |

Origin Domainにはパスを含めず、Stage名はOrigin Pathで一度だけ付与する。
CDKでOrigin Pathが自動設定される場合も、最終的な値が`/dev`となるようにし、
FunctionやリソースパスでStage名を重複付与しない。

`AllViewerExceptHostHeader`でクエリ文字列を転送し、
ブラウザのHostヘッダーは転送せず、API Gateway Originのホスト名を使用する。

転送例：

```text
Browser:       /api/streams?limit=20&offset=0
Function後:    /streams?limit=20&offset=0
Origin送信時:  /dev/streams?limit=20&offset=0
API Resource:  /streams（Stage: dev）
```

CloudFront FunctionはFrontendStackで作成・公開し、
LIVEステージのFunctionをBehaviorに関連付ける。

デプロイ後は、`api.md`に定義した全6エンドポイントについて
CloudFront経由で既存のAPIリソースへ到達できること、
`limit`・`offset`が維持されること、
Frontend静的ファイルの配信が維持されることを確認する。
あわせて、CloudFront経由のFrontendオブジェクト取得が成功すること、
S3の直接URLによる匿名取得が403となること、Bucket Policyの`AWS:SourceArn`が
作成したDistribution ARNだけに一致することを確認する。

---

## 13. シークレット管理

YouTube Data API KeyやOAuth 2.0認証情報等のシークレット情報は、
ソースコードやGitHub Repositoryへ保存しない。

情報の性質に応じて、
AWS Systems Manager Parameter StoreとAWS Secrets Managerを利用する。

### 13.1. YouTube Data API Key

YouTube Data API KeyはParameter Storeの`SecureString`で管理する。

例：

```text
/stream-insight/<environment>/youtube/api-key
```

Parameter値はCDKで作成・更新せず、安全な運用手順によって事前投入した既存Parameterを参照する。
CDKからLambdaへ渡すのはParameter名だけとし、API Keyの値をCDK context、`cdk.json`、
CloudFormation Output、Lambda Environment Variableまたはソースコードへ含めない。

Data Collector LambdaはIAM Role経由で実行時に`GetParameter(WithDecryption=true)`を呼び出し、
取得値をLambda実行環境内だけでキャッシュする。権限は対象Parameter ARNへ限定する。
Customer Managed KMS Keyを使用する場合だけ、対象Keyへの`kms:Decrypt`も付与する。

YouTube APIが認証エラーを返した場合はキャッシュを破棄し、同じLambda呼び出し内でSSMから
1回だけ再取得する。再取得した値が旧値と同一ならAPIを再試行せず、異なる場合だけ1回再試行する。
再取得とAPI再試行に必要な時間を確保できない場合は`TIME_BUDGET`でOperationを終了する。
固定TTL方式は正常時のSSM呼び出し増加とTTL中の旧Key利用を避けるため採用しない。

### 13.2. YouTube OAuth 2.0

公開・非所有ライブの取得では、`architecture.md`の4.3.10節に記録した実地検証結果に基づき
API Key方式を採用する。API Key方式で認証・認可エラーが再現し、API設定やKey制限の問題を
除外できた場合だけ、最小のread-only scopeによるOAuth 2.0方式を再検討する。

OAuth Client、Refresh Token、Access Token取得処理およびOAuth用Secretは作成しない。
OAuth方式を採用する場合は、Data Collector Lambdaから利用する認証情報を次の方針で安全に管理する。

PoCでは初回認可を開発者または運用者が手動で実施する。

認可フロー：

```text
Developer / Operator
        ↓
YouTube OAuth 2.0 Authorization
        ↓
Authorization Code
        ↓
Refresh Token
        ↓
AWS Secrets Manager
        ↓
Data Collector Lambda
        ↓
Access Token取得
        ↓
YouTube Data API
```

以下の情報はGitHub Repositoryやソースコードへ保存しない。

- OAuth Client ID
- OAuth Client Secret
- Refresh Token
- Access Token

OAuth Client情報およびRefresh TokenはAWS Secrets Managerで管理する。

例：

```text
stream-insight/dev/youtube/oauth
```

Data Collector Lambdaには、
対象Secretを取得するための最小限のIAM権限を付与する。

Data Collector LambdaはRefresh Tokenを利用して
必要に応じてAccess Tokenを取得する。

Access Tokenは原則としてLambda実行中のみ利用し、
永続保存を必須としない。

Refresh Tokenの失効や認可取り消し等によって
Access Tokenを取得できない場合は、
運用者が再度OAuth 2.0認可を実施する。

PoCではOAuth 2.0認可画面および認可管理用Web UIは実装しない。

### 13.3. Aurora PostgreSQL

アプリケーションLambdaはIAM DB認証を使用するため、
DBパスワードを保持・取得しない。

Aurora管理者資格情報だけをSecrets Managerで管理し、
Issue #11ではスキーマ適用を行うMigration Lambdaからのみ利用する。
Application DBユーザーの作成は後続Issueで扱う。
Migration LambdaはVPC外からRDS Data APIを呼び出すため、
Secrets Manager Interface VPC Endpointは作成しない。
詳細は10.2節および10.3節に定義する。

---

## 14. IAM

各サービスには必要最小限の権限のみを付与する。

### Data Collector Lambda

```text
S3 PutObject / GetObject
Resource: <Raw Data Bucket ARN>/outbox/*
S3 ListBucket
Resource: <Raw Data Bucket ARN>
Condition: StringLike s3:prefix = outbox/*
SQS SendMessage
SSM GetParameter
Resource: <API Key SecureString Parameter ARN>
KMS Decrypt: Customer Managed KMS Keyを使用する場合だけ対象Key ARN
Secrets Manager GetSecretValue: OAuth採用時だけ対象Secret ARN
CloudWatch Logs
```

Data Collector Lambdaには`rds-db:*`、`rds-data:*`、Aurora管理者Secretへのアクセス、
VPC ENI管理権限を付与しない。S3 Object権限は`outbox/*`に限定し、Bucketの`ListBucket`権限は
`s3:prefix=outbox/*`条件で限定する。SQS権限は対象Comment Queueだけに限定する。

### Stream Metadata Lambda

Issue #13で以下を設定する。

```text
rds-db:connect
Resource: arn:aws:rds-db:<region>:<account-id>:dbuser:<cluster-resource-id>/stream_metadata_user
CloudWatch Logs: 明示作成したStream Metadata Lambda Log Groupのみ
VPC ENI管理: LambdaのVPC配置に必要なEC2操作
```

`rds-db:connect`はRDS Cluster ARNではなく、Aurora DB Cluster Resource IDと
`stream_metadata_user`を組み合わせたARNへ限定する。CDKでは公開済み`DatabaseCluster`の
`grantConnect()`を利用でき、StorageStackからResource IDやAurora Security Groupを
追加公開する必要はない。

VPC Lambdaに必要な`ec2:CreateNetworkInterface`、`ec2:DescribeNetworkInterfaces`、
`ec2:DescribeSubnets`、`ec2:DeleteNetworkInterface`、`ec2:AssignPrivateIpAddresses`および
`ec2:UnassignPrivateIpAddresses`は、これらのActionが要求する範囲でResource `*`を許可する。
これはDB接続対象のwildcard化を意味せず、`rds-db:connect`は上記の専用DB userへ限定する。

### Analyzer Lambda

以下は後続のAnalyzer Lambda実装Issueで設定する。

```text
sqs:ReceiveMessage
sqs:DeleteMessage
sqs:GetQueueAttributes
Resource: <Comment Queue ARN>
S3 PutObject
rds-db:connect
Resource: arn:aws:rds-db:<region>:<account-id>:dbuser:<cluster-resource-id>/analyzer_user
CloudWatch Logs
```

Comment QueueはSSE-SQSを使用するため、Analyzer LambdaにはSQS暗号化用の`kms:Decrypt`を付与しない。

### Analysis Finalizer Lambda

以下は後続のAnalysis Finalizer Lambda実装Issueで設定する。

```text
rds-db:connect
Resource: arn:aws:rds-db:<region>:<account-id>:dbuser:<cluster-resource-id>/analysis_finalizer_user
CloudWatch Logs
```

### API Lambda

以下は後続のAPI Lambda実装Issueで設定する。

```text
rds-db:connect
Resource: arn:aws:rds-db:<region>:<account-id>:dbuser:<cluster-resource-id>/api_readonly_user
CloudWatch Logs
```

### Migration Lambda

```text
rds-data:BeginTransaction
rds-data:ExecuteStatement
rds-data:CommitTransaction
rds-data:RollbackTransaction
Resource: <Aurora cluster ARN>
secretsmanager:GetSecretValue
Resource: <stream-insight/dev/aurora/admin Secret ARN>
CloudWatch Logs
```

現状はCustomer Managed KMS Keyを使用しないため、Migration用途の追加`kms:Decrypt`は付与しない。

`rds-db:connect`のResourceはLambdaごとのDBユーザーへ限定する。
Migration Lambda以外のアプリケーションLambdaには、
Aurora管理者Secretへのアクセスを許可しない。

### Step Functions

```text
Lambda InvokeFunction
Resource: 対象Data Collector Lambda / Stream Metadata Lambda / 後続Workflow Lambdaのみ
CloudWatch Logs
```

Data Collector LambdaおよびStream Metadata LambdaのInvoke権限は、対象State Machine実行Roleに限定する。
`SEND_REGISTERED_BATCHES`はState Machine内で`REGISTER_BATCHES`成功分岐からだけ到達可能とし、
広いprincipalを許可するLambda resource-based policyは追加しない。人間または他サービスによる
直接Invokeは、同一account内のIAM identity policyで明示した運用Roleを除いて許可しない。
`registeredBatchCount`は登録済みの暗号学的証明ではないため、状態遷移、同一Descriptorの受け渡し、
Lambda側の入力検証およびこのIAM境界を組み合わせて未登録送信を防止する。

S3 Gateway VPC EndpointのEndpoint Policyでは、
Raw Data Bucketへの必要なアクセスのみを許可する。

Raw Data BucketのBucket Policyについても、
Data Collector Lambdaによる`outbox/`の読み書きと、
Analyzer Lambdaによる`raw/`へのRaw Data保存に必要なアクセスのみを許可する。

最小権限の原則を適用する。

---

## 15. ログ・監視

Lambda、API GatewayおよびStep FunctionsのログはCloudWatch Logsへ出力する。

PoCではログを無期限に保持せず、
CDKによって各Log Groupの保持期間と削除ポリシーを明示的に設定する。

### 15.1. ログ保持期間

PoCではCloudWatch Logsの保持期間を以下とする。

| ログ                         | 保持期間 | スタック削除時 |
| ---------------------------- | -------: | -------------- |
| Data Collector Lambda        |      7日 | 削除           |
| Stream Metadata Lambda       |      7日 | 削除           |
| Analyzer Lambda              |      7日 | 削除           |
| Analysis Finalizer Lambda    |      7日 | 削除           |
| API Lambda                   |      7日 | 削除           |
| Migration Lambda             |      7日 | 削除           |
| API Gateway Access Log       |      7日 | 削除           |
| Step Functions Execution Log |      7日 | 削除           |

CDKでは各Log Groupに対して以下を設定する。

```text
Retention: 7 days
Removal Policy: DESTROY
```

Lambdaのロググループについても、
Lambdaによる暗黙的な無期限保持に依存せず、
CDK管理下で保持期間を明示する。

Migration Lambdaの`/aws/lambda/<migration-function-name>` Log GroupもCDKで明示的に作成し、
Custom Resourceが同Lambdaを初めて呼び出す前に作成される依存関係を設定する。
保持期間は7日、Removal PolicyはDESTROYとする。

PoCの`dev`環境では、
CloudFormation Stack削除時に対象Log Groupも削除する。

本番環境を構築する場合は、
監査・障害調査要件を確認したうえで保持期間およびRemoval Policyを再設計する。

---

### 15.2. ログ出力方針

ログには運用・障害調査に必要な情報のみを出力する。

以下はログへ出力しない。

- コメント本文
- YouTube APIレスポンス全体
- SQSメッセージ本文全体
- Raw Data
- OAuth Client Secret
- Refresh Token
- Access Token
- YouTube Data API Key
- IAM DB認証トークン
- DB PasswordおよびSecret値
- 完全なDB接続文字列
- `pg` Client設定全体
- Lambda event全体
- 不要なSQL全文およびSQL parameter値
- その他の認証情報

コメント処理の追跡が必要な場合は、
本文ではなく以下のような処理管理用情報を利用する。

```text
streamId
batchId
処理件数
処理時間
処理結果
エラー種別
```

Stream Metadata Lambdaは、必要な場合に限りAWS Request ID、Operation、内部ID、
機密情報を含まないerror classification、PostgreSQL error code、retry回数およびelapsed timeを
構造化ログとして記録する。入力値やDB Client error objectをそのままシリアライズしない。

エラー発生時も、
外部APIレスポンスやSQSメッセージをそのままログへ出力しない。

必要なエラーコードやステータス等のみを抽出して記録する。

---

### 15.3. 監視対象

主な監視対象：

- Lambda Error
- Lambda Duration
- Lambda Throttle
- API Lambda Throttle
- Step Functions Execution Failed
- Step Functions Execution Timed Out
- SQS Queue Depth
- SQS DLQ Messages
- Analysis Finalizer Lambda Error
- API Gateway 4xx
- API Gateway 5xx
- API Gateway 429
- Auroraエラー
- YouTube APIエラー
- OAuth 2.0 Token取得エラー

PoCでは最低限のCloudWatch Alarmを設定する。

対象：

```text
API Gateway 5xx
API Gateway 429
API Lambda Throttle
SQS DLQ Messages
Analysis Finalizer Lambda Error
Step Functions Execution Failed
Step Functions Execution Timed Out
```

---

### 15.4. コスト監視

PoCの想定外利用による課金増加を早期に検知するため、
AWS Budgetsを設定する。

月額予算を設定し、
実績コストまたは予測コストが設定したしきい値を超えた場合に通知する。

具体的な月額予算額および通知先は、
利用開始時の想定コストに基づいて決定する。

PoCでは少なくとも以下の通知段階を設定する。

```text
50%
80%
100%
```

AWS Budgetsはコスト超過を自動的に完全停止する仕組みではないため、
API Gateway ThrottlingおよびLambda Reserved Concurrencyと組み合わせて利用する。

---

## 16. AWS CDK

AWSリソースはAWS CDKで管理する。

利用言語：

```text
TypeScript
```

想定ディレクトリ：

```text
infrastructure/
├── bin/
│   └── stream-insight.ts
│
├── lib/
│   ├── network-stack.ts
│   ├── storage-stack.ts
│   ├── backend-stack.ts
│   └── frontend-stack.ts
│
├── test/
├── cdk.json
├── package.json
└── tsconfig.json
```

CloudWatch LogsについてもCDK管理対象とし、
保持期間およびRemoval Policyをコード上で明示する。

### 16.1. CDKビルド依存の既知リスク

Issue #18で、CDK開発環境をNode.js 22以降とし、`aws-cdk-lib@2.277.0`、
`aws-cdk@2.1148.1`へ更新した。`aws-cdk-lib`にbundleされる依存は
`minimatch@10.2.6`、`brace-expansion@5.0.13`となる。

`brace-expansion@5.0.13`は、以下のAdvisoryの修正版をすべて満たす。

- `GHSA-6j4f-fj2g-mc7p`（5.0.10で修正）
- `GHSA-qhr7-859c-m2p7`（5.0.11で修正）
- `GHSA-q2hr-2g5m-vwhr`（5.0.12で修正）

一方、`minimatch@10.2.6`は`GHSA-g3hv-75wg-m249`の影響範囲
（`>=7.0.0 <11.0.1`）に含まれる。上流修正PR `aws/aws-cdk#39595`は
2026-11-13にmainへマージ済みだが、2026-11-15時点の最新安定版2.277.0には未収録である。
`minimatch`は`aws-cdk-lib`のbundle dependencyであり利用側の`npm overrides`では解消できないため、
同PRを含む最初の安定版が公開された時点で再更新する。

対象パッケージはCDKのsynth・デプロイ環境だけで使用され、Lambda bundleには含まれない。
本プロジェクトは外部入力をCDKのglob patternとして処理しないため実運用上の露出は限定的だが、
Advisory自体は未解消として管理する。`npm audit --omit=dev`が0件の場合も、個別Advisoryとの照合を優先する。

---

## 17. CDK Stack構成

PoCでは以下のStack構成を基本とする。

### NetworkStack

管理対象：

- VPC
- Subnet
- Security Group
- S3 Gateway VPC Endpoint

### StorageStack

管理対象：

- Raw Data S3
- Aurora Serverless v2（IAM DB認証およびRDS Data API有効）
- Aurora管理者Secret
- Aurora Security Group

### BackendStack

管理対象：

- SQS
- DLQ
- Data Collector Lambda
- VPC外のMigration Lambda / Custom Resource
- Stream Metadata Lambda
- Analyzer Lambda
- Analysis Finalizer Lambda
- API Lambda
- Step Functions State Machine
- API Gateway
- API Gateway Throttling
- Lambda Log Groups
- API Gateway Access Log Group
- Step Functions Log Group
- Parameter Store
- YouTube API Key Parameter名の参照（OAuth採用時だけOAuth用Secrets Manager Secret）
- Lambda実行RoleおよびDBユーザー単位の`rds-db:connect` Policy（後続のApplication Lambda実装Issueで追加）
- CloudWatch Alarm
- AWS Budget

`stream-insight.ts`からBackendStackへ渡すStream Metadata Lambda用Resourceは次に限定する。

- NetworkStackのVPC
- NetworkStackのApplication Security Group
- StorageStackのDatabaseCluster

Stream Metadata Lambdaが直接利用しないRaw Data BucketおよびS3 Gateway VPC Endpointは渡さない。
Database endpoint、port、DB Cluster Resource ID、IAM connect grantおよびSecurity Group接続設定は
公開済みDatabaseClusterから取得する。Aurora Security GroupやResource IDを新たな
`public readonly` propertyとして公開しない。

Data Collector Lambda用には、`BackendStackProps`へ`rawDataBucket: s3.IBucket`を追加し、
StorageStackが`public readonly rawDataBucket`として公開するBucketを`stream-insight.ts`から渡す。
Data Collectorの`RAW_DATA_BUCKET_NAME`には`rawDataBucket.bucketName`を設定する。
実行Roleには対象Bucketの`outbox/*`に対する`s3:PutObject`と`s3:GetObject`を付与する。
未作成Objectの404判別に必要な`s3:ListBucket`は対象Bucket ARNへの別Statementとし、
`s3:prefix=outbox/*`条件を付ける。`raw/*`や他Bucketへの権限は付与しない。これによりBucket参照による
BackendStack → StorageStackの既存依存関係へ統合し、名前による再検索や手動ARN構築を行わない。

BackendStack内では`DatabaseMigration` Custom Resourceを参照可能なconstructとして保持し、
Stream Metadata Lambdaから明示依存を設定する。Stack間依存はVPCとApplication Security Groupの参照による
BackendStack → NetworkStack、およびDatabaseClusterとRaw Data Bucket参照による
BackendStack → StorageStackとする。

CloudWatch Log Groupsには以下を設定する。

```text
Retention: 7 days
Removal Policy: DESTROY
```

Analyzer LambdaのSQS Event Source Mappingでは
Partial Batch Responseを有効化し、Batch Sizeを1、Maximum Concurrencyを2に設定する。

Analyzer LambdaにはReserved Concurrencyとして2を設定する。

Analysis Finalizer LambdaにはReserved Concurrencyとして1を設定する。

API LambdaにはReserved Concurrencyを設定する。

### FrontendStack

管理対象：

- Frontend S3
- CloudFront
- Frontend S3 Origin
- Frontend S3 Origin用CloudFront OAC
- Distribution ARNに限定したFrontend S3 Bucket Policy
- API Gateway Origin
- `/api/*` Cache Behavior
- APIパス変換用CloudFront Function（公開およびviewer-requestへの関連付け）
- API Gateway Origin Path（`/dev`）
- API用Cache PolicyおよびOrigin Request Policyの関連付け

---

## 18. 環境

PoCでは環境を増やしすぎない。

当初は以下のみとする。

```text
dev
```

本番公開を検討する段階で、

```text
dev
prod
```

へ分離する。

---

## 19. リソース命名規則

基本形式：

```text
stream-insight-<environment>-<resource>
```

例：

```text
stream-insight-dev-raw
stream-insight-dev-comment-queue
stream-insight-dev-stream-metadata
stream-insight-dev-analyzer
stream-insight-dev-api
stream-insight-dev-collection-workflow
```

グローバルに一意な名前が必要なリソースについては、
AWS Account ID等を付与する。

---

## 20. タグ

AWSリソースには可能な限り以下のタグを付与する。

```text
Project     = stream-insight
Environment = dev
ManagedBy   = cdk
```

コスト確認およびリソース管理に利用する。

---

## 21. コスト方針

PoCでは以下を重視する。

- 常時稼働サーバーを使用しない
- Lambdaを利用する
- Step Functionsによって長時間処理を分割する
- Raw DataはS3へ保存する
- Raw Dataを7日で削除する
- NAT Gatewayを原則として使用しない
- S3アクセスにはGateway VPC Endpointを利用する
- DB実行時認証にはIAM DB認証を利用し、アプリケーションLambdaへDBパスワードを配布しない
- DBスキーマ適用にはRDS Data APIを利用し、Migration用Interface VPC Endpointの固定費を発生させない
- API GatewayにThrottlingを設定する
- API LambdaにReserved Concurrencyを設定する
- Analyzer LambdaのMaximum ConcurrencyおよびReserved Concurrencyを2に設定する
- PoCではRDS Proxyを使用せず、必要性が確認された場合に導入を検討する
- AWS Budgetsでコストを監視する
- Auroraのキャパシティを必要最小限にする
- CloudWatch Logsの保持期間を7日に設定する
- PoCのdev Stack削除時にCloudWatch Log Groupsを削除する
- Secrets Managerに保存するSecret数を必要最小限にする

---

## 22. 将来拡張

PoC完了後、以下を検討する。

- EventBridgeによるライブ配信自動検出
- EventBridgeによる収集ワークフロー自動開始
- Step Functionsワークフローの高度化
- Amazon Bedrock
- Amazon Athena
- Amazon Cognito
- AWS WAF
- APIキー管理
- Custom Domain
- Route 53
- CI/CD
- dev / staging / prod環境分離
- OAuth 2.0認可管理UI
