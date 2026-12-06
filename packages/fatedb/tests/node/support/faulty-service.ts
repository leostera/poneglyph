// Test-only fault seam, never deployed: partitions that fail with a private detail, to show that
// none of it crosses RPC.
import { PartitionDO as Partition } from "../../../src/server/index.js";
import { PRIVATE_DETAIL } from "./private-detail.js";
export { default, GraphRootDO, IndexShardDO } from "../../../src/server/index.js";

export class PartitionDO extends Partition {
  override async append(): Promise<never> { throw new Error(PRIVATE_DETAIL); }
  override async sessionTail(): Promise<never> { throw new Error(PRIVATE_DETAIL); }
}
