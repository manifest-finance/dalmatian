// The team-management store contract (test/support/team-management.ts) and the unclaimed-team store contract
// (test/support/unclaimed-team.ts) on the memory store; test/dynamo runs the same suites on DynamoDB Local.
import { MemoryStores } from "../../src/store/memory.js";
import { teamManagementStoreTests } from "../support/team-management.js";
import { unclaimedTeamStoreTests } from "../support/unclaimed-team.js";

describe("team management store (memory)", () => {
  let stores: MemoryStores;
  beforeEach(() => {
    stores = new MemoryStores();
  });
  teamManagementStoreTests(() => stores);
});

describe("unclaimed team store (memory)", () => {
  let stores: MemoryStores;
  beforeEach(() => {
    stores = new MemoryStores();
  });
  unclaimedTeamStoreTests(() => stores);
});
