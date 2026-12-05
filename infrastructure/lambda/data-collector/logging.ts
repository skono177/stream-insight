/**
 * Data Collectorが出力を許可する構造化ログ項目。
 * API Key、コメント本文、Lambda event全体を型の境界から除外する。
 */
export interface LogFields {
  readonly event: 'operation_succeeded' | 'operation_failed';
  readonly awsRequestId: string;
  readonly operation?: string;
  readonly streamId?: string;
  readonly collectionJobId?: string;
  readonly classification?: string;
  readonly externalReason?: string;
  readonly httpStatus?: number;
  readonly elapsedMs: number;
}

export interface Logger { log(fields: LogFields): void }

export const consoleLogger: Logger = {
  log: (fields) => console.log(JSON.stringify(fields)),
};
