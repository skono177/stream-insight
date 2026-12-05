/** フロントエンド層の拡張境界を確保する、現時点ではリソースを持たないStack。 */
import { Stack, StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';

/** フロントエンドリソースをバックエンドと独立して追加できるようにするStack。 */
export class FrontendStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);
  }
}
