// The hourly sweep of unclaimed teams past delete_at, on the memory stores (DynamoDB Local: test/dynamo).
import { MemoryStores } from "../../src/store/memory.js";
import { signupSweeperTests } from "../support/signup-sweeper.js";

describe("signup sweeper", () => signupSweeperTests(() => new MemoryStores()));
