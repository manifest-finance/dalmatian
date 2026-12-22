import { MemoryStores } from "../../src/store/memory.js";
import { linkStoreTests } from "../support/links.js";

describe("channel links (memory)", () => {
  const stores = new MemoryStores();
  linkStoreTests(() => stores);
});
