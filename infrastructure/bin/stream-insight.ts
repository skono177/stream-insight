/**
 * Stream Insightの各Stackを組み立てるCDKエントリーポイント。
 * ConstructをPropsで受け渡すことで、CDKにCross-stack referenceとデプロイ順序を解決させる。
 */
import { App, Tags } from 'aws-cdk-lib';
import { NetworkStack } from '../lib/network-stack';
import { StorageStack } from '../lib/storage-stack';
import { BackendStack } from '../lib/backend-stack';
import { FrontendStack } from '../lib/frontend-stack';

const app = new App();
const environment = app.node.tryGetContext('environment') as string;
const awsEnvironment = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: 'ap-northeast-1',
};

if (environment !== 'dev') {
  throw new Error(`Unsupported environment: ${environment}`);
}

Tags.of(app).add('Project', 'stream-insight');
Tags.of(app).add('Environment', environment);
Tags.of(app).add('ManagedBy', 'cdk');

const networkStack = new NetworkStack(app, `stream-insight-${environment}-network`, {
  env: awsEnvironment,
});
const storageStack = new StorageStack(app, `stream-insight-${environment}-storage`, {
  env: awsEnvironment,
  vpc: networkStack.vpc,
});
new BackendStack(app, `stream-insight-${environment}-backend`, {
  env: awsEnvironment,
  databaseCluster: storageStack.databaseCluster,
  rawDataBucket: storageStack.rawDataBucket,
  vpc: networkStack.vpc,
  applicationSecurityGroup: networkStack.applicationSecurityGroup,
});
new FrontendStack(app, `stream-insight-${environment}-frontend`, { env: awsEnvironment });
