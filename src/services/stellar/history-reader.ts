import { rpc } from '@stellar/stellar-sdk';
import { config } from '../../config';

export interface HistoryReader {
  readonly name: 'rpc-archive';
  getTransaction(hash: string): Promise<rpc.Api.GetTransactionResponse>;
}
export class RpcArchiveHistoryReader implements HistoryReader {
  readonly name = 'rpc-archive' as const;
  private readonly server: rpc.Server;
  constructor(url = config.PAYMENT_HISTORY_RPC_URL!) {
    this.server = new rpc.Server(url, { allowHttp: url.startsWith('http://') });
  }
  getTransaction(hash: string) { return this.server.getTransaction(hash); }
}
let reader: HistoryReader | null = null;
export function getHistoryReader(): HistoryReader | null {
  if (config.PAYMENT_HISTORY_SOURCE === 'none') return null;
  return reader ??= new RpcArchiveHistoryReader();
}
export function setHistoryReaderForTest(next: HistoryReader | null): HistoryReader | null {
  const prev = reader; reader = next; return prev;
}
