// DynamoDB stores against DynamoDB Local. Set DYNAMODB_ENDPOINT (CI runs the
// amazon/dynamodb-local service; locally:
//   docker run --rm -p 8000:8000 amazon/dynamodb-local
//   DYNAMODB_ENDPOINT=http://127.0.0.1:8000 npm test
// Without it these tests are skipped, and say so.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { MemoryApplyQueue } from "../../src/apply-queue.js";
import { createApp } from "../../src/app.js";
import { StaticTokenVerifier } from "../../src/auth/static.js";
import { ChainVerifier, orgPrincipal, userPrincipal } from "../../src/auth/verifier.js";
import { personalSlug } from "../../src/domain/personal.js";
import { UnsupportedBacktester } from "../../src/backtest.js";
import { DEFAULT_NETWORKS } from "../../src/domain/schema.js";
import type { Alert, Monitor } from "../../src/domain/types.js";
import { createHttpServer, listen } from "../../src/http.js";
import { silentLogger } from "../../src/log.js";
import { LocalKeyCipher } from "../../src/secrets/cipher.js";
import {
  DYNAMODB_ITEM_BYTES,
  MAX_CHANNEL_NAME_LENGTH,
  MAX_CHANNELS_PER_TEAM,
  MAX_MONITOR_SET_BYTES,
  MAX_SECRET_CIPHERTEXT_BYTES,
  MAX_TEAM_LIMIT,
  MAX_TEAM_NAME_BYTES,
  MAX_TEAM_PLAN_BYTES,
  MAX_TEAM_SLUG_LENGTH,
  TEAM_ITEM_WORST_CASE_BYTES,
} from "../../src/domain/limits.js";
import { RejectionConflict } from "../../src/compiler/rejections.js";
import {
  DynamoFeedbackStore,
  DynamoRejectionStore,
  DynamoAlertStore,
  DynamoStores,
  DynamoTeamStore,
  documentClient,
  type DynamoTables,
} from "../../src/store/dynamo.js";
import {
  DYNAMODB_TRANSACTION_BYTES,
  MAX_COMPILE_REASON,
  MAX_SHARED_ENTRY_BYTES,
  MAX_SHARED_FUNCTION_ENTRIES_PER_APPLY,
} from "../../src/store/types.js";
import { changedFunctionAddresses, sharedEntryBytes, withTeamFunctions } from "../../src/compiler/index.js";
import {
  BatchWriteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  ScanCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { newInvite, type Actor } from "../../src/domain/teams.js";
import { DynamoTeamRulesSource } from "../../src/compiler/lambda.js";
import { parseEngineStatus } from "../../src/engine/status-file.js";
import { TeamTokenVerifier } from "../../src/auth/team-token.js";
import { hashSecret, newToken, tokenPrincipal, type TokenRecord } from "../../src/domain/tokens.js";
import { linkStoreTests } from "../support/links.js";
import { FEEDBACK_RETENTION_DAYS, type FeedbackRecord } from "../../src/domain/feedback.js";
import { teamManagementStoreTests } from "../support/team-management.js";
import { unclaimedTeamStoreTests } from "../support/unclaimed-team.js";
import { signupSweeperTests } from "../support/signup-sweeper.js";
import { testSendStoreTests } from "../support/test-sends.js";
import { newUnclaimedTeam } from "../../src/domain/unclaimed.js";
import { signupSweeperFromEnv } from "../../src/signup/sweeper.js";
import { createTables } from "../../src/store/dynamo-tables.js";

const endpoint = process.env.DYNAMODB_ENDPOINT;
const clientConfig = {
  endpoint,
  region: "us-east-2",
  credentials: { accessKeyId: "local", secretAccessKey: "local" },
};

const M = (name: string, extra: Partial<Monitor> = {}): Monitor => ({
  name,
  network: "ethereum_mainnet",
  address: "0x0000000000000000000000000000000000000001",
  events: ["event Upgraded(address indexed implementation)"],
  expression: null,
  severity: "HIGH",
  channels: ["security"],
  enabled: true,
  ...extra,
});
const H = 3600_000;
const alert = (id: string, monitor: string, msAgo: number, now: number): Alert => ({
  id,
  monitor,
  severity: "HIGH",
  at: new Date(now - msAgo).toISOString(),
  network: "ethereum_mainnet",
  tx_hash: "0x" + id,
  summary: `alert ${id}`,
});

describe("DynamoDB stores (DynamoDB Local)", function () {
  let stores: DynamoStores;
  let tables: DynamoTables;
  const me = [userPrincipal("user_1")];

  before(async function () {
    if (!endpoint) {
      console.log("    DYNAMODB_ENDPOINT is not set; skipping the DynamoDB tests");
      this.skip();
    }
    const suffix = randomBytes(4).toString("hex");
    tables = { teams: `teams-${suffix}`, plans: `plans-${suffix}`, alerts: `alerts-${suffix}` };
    await createTables(new DynamoDBClient(clientConfig), tables);
    stores = new DynamoStores(documentClient(clientConfig), tables);
    // A fresh table has nothing to backfill: building the index only writes the marker apply requires.
    assert.equal(await stores.teams.indexStoredFunctions(), 0);
  });

  // Each test gets its own team, so tests share the tables without sharing state.
  let slug: string;
  beforeEach(async () => {
    slug = `t-${randomBytes(4).toString("hex")}`;
    await stores.teams.putTeam({ slug, name: "Team", plan: "starter", limit: 10 });
    await stores.teams.addMember(slug, me[0]);
    await stores.teams.addChannel(slug, { name: "security", type: "discord" }, "ct-security");
  });

  describe("teams and membership", () => {
    it("a member reads the team; anyone else gets null, as for a missing team", async () => {
      const t = await stores.teams.getTeam(slug, me);
      assert.deepEqual(t, {
        slug,
        name: "Team",
        plan: "starter",
        limit: 10,
        revision: 0,
        monitors: [],
        channels: [{ name: "security", type: "discord" }],
      });
      assert.equal(await stores.teams.getTeam(slug, [userPrincipal("user_2")]), null);
      assert.equal(await stores.teams.getTeam("missing-team", me), null);
    });

    it("an org principal grants membership and lists the team", async () => {
      const org = orgPrincipal(`org_${slug}`);
      await stores.teams.addMember(slug, org);
      assert.ok(await stores.teams.getTeam(slug, [org]));
      assert.deepEqual(
        (await stores.teams.listTeams([org])).map((t) => t.slug),
        [slug],
      );
    });

    it("deleteTeam with forget leaves a tombstone without the name and creator; without it, both stay", async () => {
      const db = documentClient(clientConfig);
      const item = async (s: string) => {
        const key = { pk: `TEAM#${s}`, sk: "TEAM" };
        const out = await db.send(new GetCommand({ TableName: tables.teams, Key: key, ConsistentRead: true }));
        return out.Item!;
      };
      const o = userPrincipal(`u_${randomBytes(4).toString("hex")}`);
      const actor: Actor = { user: o, principals: [o] };
      const make = async () => {
        const t = { slug: `fg-${randomBytes(4).toString("hex")}`, name: "Secret name", plan: "personal", limit: 10 };
        assert.equal(await stores.teams.createTeam(t, o, o.slice(5), 10, Date.now()), "created");
        return t.slug;
      };
      const forgotten = await make();
      const kept = await make();
      const fv = (await stores.billing.get(forgotten)).version;
      const kv = (await stores.billing.get(kept)).version;
      assert.equal(await stores.teams.deleteTeam(forgotten, 0, fv, actor, { forget: true }), "deleted");
      assert.equal(await stores.teams.deleteTeam(kept, 0, kv, actor), "deleted");
      const f = await item(forgotten);
      assert.ok(f.deleted_at !== undefined);
      assert.equal(f.name, undefined);
      assert.equal(f.created_by, undefined);
      const k = await item(kept);
      assert.equal(k.name, "Secret name");
      assert.equal(k.created_by, o.slice(5));
      // The slug stays taken, and nothing of the team is readable.
      assert.equal(await stores.teams.teamExists(forgotten), true);
      assert.equal(await stores.teams.getTeam(forgotten, [o]), null);
      await stores.teams.clearDeletedTeam(forgotten);
      assert.deepEqual(await stores.teams.members(forgotten), []);
    });

    it("putTeam on an existing team keeps its monitors, channels and revision", async () => {
      await stores.teams.applyMonitors(slug, 0, [M("A")]);
      await stores.teams.putTeam({ slug, name: "Renamed", plan: "enterprise", limit: null });
      const t = (await stores.teams.getTeam(slug, me))!;
      assert.equal(t.name, "Renamed");
      assert.equal(t.limit, null);
      assert.equal(t.revision, 1);
      assert.equal(t.monitors.length, 1);
      assert.equal(t.channels.length, 1);
    });
  });

  describe("channel links", () => linkStoreTests(() => stores));

  describe("team management", () => teamManagementStoreTests(() => stores));

  describe("unclaimed teams", () => {
    // Tables of its own per test: the sign-up counters are table-wide, and the suite counts from zero.
    let fresh: DynamoStores;
    beforeEach(async () => {
      const suffix = randomBytes(4).toString("hex");
      const t = { teams: `teams-${suffix}`, plans: `plans-${suffix}`, alerts: `alerts-${suffix}` };
      await createTables(new DynamoDBClient(clientConfig), t);
      fresh = new DynamoStores(documentClient(clientConfig), t);
    });
    unclaimedTeamStoreTests(() => fresh);
  });

  describe("signup sweeper", () => {
    let t: DynamoTables;
    const freshStores = async () => {
      const suffix = randomBytes(4).toString("hex");
      t = { teams: `teams-${suffix}`, plans: `plans-${suffix}`, alerts: `alerts-${suffix}` };
      await createTables(new DynamoDBClient(clientConfig), t);
      const fresh = new DynamoStores(documentClient(clientConfig), t);
      await fresh.teams.indexStoredFunctions();
      return fresh;
    };
    signupSweeperTests(
      freshStores,
      async (slug) =>
        (
          await documentClient(clientConfig).send(
            new GetCommand({ TableName: t.teams, Key: { pk: `TEAM#${slug}`, sk: "TEAM" } }),
          )
        ).Item,
    );

    /** An unclaimed team signed up at `created`, with its token. */
    async function signedUp(stores: DynamoStores, created: number) {
      const team = newUnclaimedTeam(created);
      const { id, secret } = newToken();
      const token: TokenRecord = {
        id,
        team: team.slug,
        name: "signup",
        secretHash: hashSecret(secret),
        createdBy: "signup",
        createdAt: created,
        expiresAt: created + 90 * 24 * H,
        revokedAt: null,
      };
      const limits = { ipKey: `ip-${id}`, ipMax: 5, ipTtl: 1, cap: 1000 };
      assert.equal(await stores.teams.createUnclaimedTeam(team, token, limits), "created");
      return team;
    }

    it("lists the removed teams of every page of the table", async () => {
      const fresh = await freshStores();
      const now = Date.now();
      const slugs: string[] = [];
      for (let n = 0; n < 2; n++) {
        const team = await signedUp(fresh, now - 40 * 24 * H);
        assert.equal(await fresh.teams.removeUnclaimedTeam(team.slug, 0, now), "removed");
        slugs.push(team.slug);
      }
      const db = documentClient(clientConfig);
      const send = db.send.bind(db) as (c: unknown) => Promise<any>;
      (db as any).send = (c: unknown) => send(c instanceof ScanCommand ? new ScanCommand({ ...c.input, Limit: 1 }) : c);
      const listed = await new DynamoStores(db, t).teams.pendingRemovals();
      assert.deepEqual(listed.map((r) => r.slug).sort(), slugs.sort());
    });

    it("the sweep the Lambda runs deletes the alerts from the alerts table", async () => {
      const fresh = await freshStores();
      const now = Date.now();
      const team = await signedUp(fresh, now - 40 * 24 * H);
      await fresh.alerts.record(team.slug, alert("a1", "A", H, now));
      await fresh.alerts.recordLastAlert(team.slug, "A", new Date(now - H).toISOString());
      // The client signupSweeperFromEnv makes reads its settings from the environment: DynamoDB Local, no profile.
      const local: Record<string, string | undefined> = {
        AWS_ENDPOINT_URL_DYNAMODB: endpoint,
        AWS_REGION: clientConfig.region,
        AWS_ACCESS_KEY_ID: "local",
        AWS_SECRET_ACCESS_KEY: "local",
        AWS_SESSION_TOKEN: undefined,
        AWS_PROFILE: undefined,
      };
      const before = Object.keys(local).map((k) => [k, process.env[k]] as const);
      const set = (k: string, v: string | undefined) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      for (const [k, v] of Object.entries(local)) set(k, v);
      try {
        const sweep = signupSweeperFromEnv({ LOOKOUT_TEAMS_TABLE: t.teams, LOOKOUT_ALERTS_TABLE: t.alerts });
        assert.deepEqual(await sweep(), { removed: 1, failed: 0, unfinished: 0 });
      } finally {
        for (const [k, v] of before) set(k, v);
      }
      assert.equal(await fresh.alerts.deleteAll(team.slug), 0);
    });
  });

  // A membership or billing change injected at a chosen point of another write, through a client that runs it just
  // before the first command the predicate matches (review).
  describe("team management fencing", () => {
    const now = Date.now();
    const as = (user: string): Actor => ({ user, principals: [user] });
    async function twoOwners() {
      const team = `fence-${randomBytes(4).toString("hex")}`;
      const a = userPrincipal(`u_${randomBytes(4).toString("hex")}`);
      const b = userPrincipal(`u_${randomBytes(4).toString("hex")}`);
      assert.equal(
        await stores.teams.createTeam({ slug: team, name: "Fence", plan: "personal", limit: 10 }, a, a, 10, now),
        "created",
      );
      const { id, secret } = newInvite();
      const inv = {
        id,
        team,
        role: "owner" as const,
        label: null,
        secretHash: hashSecret(secret),
        createdBy: a,
        createdAt: now,
        expiresAt: now + 3600_000,
      };
      assert.equal(await stores.teams.createInvite(inv, 50, now, as(a)), "created");
      assert.equal(await stores.teams.acceptInvite(inv, as(b), now), "joined");
      return { team, a, b };
    }
    function racingStore(when: (cmd: unknown) => boolean, run: () => Promise<void>) {
      const db = documentClient(clientConfig);
      let pending: (() => Promise<void>) | null = run;
      const client = {
        send: async (cmd: any) => {
          if (pending && when(cmd)) {
            const p = pending;
            pending = null;
            await p();
          }
          return db.send(cmd);
        },
      } as unknown as DynamoDBDocumentClient;
      return new DynamoTeamStore(client, tables.teams);
    }
    const roles = async (team: string) =>
      Object.fromEntries((await stores.teams.members(team)).map((m) => [m.principal, m.role]));

    it("re-checks the actor after losing the membership fence to a demotion that lands just before the write", async () => {
      const { team, a, b } = await twoOwners();
      // a decided as an owner; b demotes a before a's write commits.
      const racing = racingStore(
        (cmd) => cmd instanceof TransactWriteCommand,
        async () => assert.equal(await stores.teams.setRole(team, a, "member", now, as(b)), "updated"),
      );
      assert.equal(await racing.setRole(team, b, "member", now, as(a)), "forbidden");
      assert.deepEqual(await roles(team), { [a]: "member", [b]: "owner" });
    });

    it("refuses an invite from an owner demoted between the check and the write", async () => {
      const { team, a, b } = await twoOwners();
      const racing = racingStore(
        (cmd) => cmd instanceof TransactWriteCommand,
        async () => assert.equal(await stores.teams.setRole(team, a, "member", now, as(b)), "updated"),
      );
      const { id, secret } = newInvite();
      const inv = {
        id,
        team,
        role: "owner" as const,
        label: null,
        secretHash: hashSecret(secret),
        createdBy: a,
        createdAt: now,
        expiresAt: now + 3600_000,
      };
      assert.equal(await racing.createInvite(inv, 50, now, as(a)), "forbidden");
      assert.equal(await stores.teams.getInvite(id), null);
    });

    it("decides from members read after the version, so a change between the two reads cannot commit stale", async () => {
      const { team, a, b } = await twoOwners();
      // b demotes a after a's store read the team item's version but before it read the members.
      const racing = racingStore(
        (cmd) => cmd instanceof QueryCommand,
        async () => assert.equal(await stores.teams.setRole(team, a, "member", now, as(b)), "updated"),
      );
      assert.equal(await racing.setRole(team, b, "member", now, as(a)), "forbidden");
      assert.deepEqual(await roles(team), { [a]: "member", [b]: "owner" });
    });

    it("names a deleted team to its owner after a failure at any batch of its clearing, and a repeat finishes", async () => {
      for (let failAt = 1; ; failAt++) {
        const { team, a, b } = await twoOwners();
        for (let i = 0; i < 26; i++) {
          const { id, secret } = newToken();
          const inv = { id, team, role: "member" as const, label: null, secretHash: hashSecret(secret), createdBy: a };
          const dates = { createdAt: now, expiresAt: now + 3600_000 };
          assert.equal(await stores.teams.createInvite({ ...inv, ...dates }, 50, now, as(a)), "created");
        }
        assert.equal(await stores.teams.deleteTeam(team, 0, 0, as(a)), "deleted");
        const db = documentClient(clientConfig);
        let batch = 0;
        const failing = {
          send: (cmd: any) => {
            if (cmd instanceof BatchWriteCommand && ++batch === failAt) return Promise.reject(new Error("throttled"));
            return db.send(cmd);
          },
        } as unknown as typeof db;
        const store = new DynamoTeamStore(failing, tables.teams);
        const failed = await store.clearDeletedTeam(team, a).then(
          () => false,
          () => true,
        );
        if (!failed) {
          // Two batches each of lookups and invites, one for b, one for a.
          assert.equal(failAt, 7);
          break;
        }
        assert.deepEqual(await stores.teams.deletedTeams(a), [team], `failed at batch ${failAt}`);
        await stores.teams.clearDeletedTeam(team, a);
        const left = await db.send(
          new QueryCommand({
            TableName: tables.teams,
            KeyConditionExpression: "pk = :pk",
            ExpressionAttributeValues: { ":pk": `TEAM#${team}` },
            ConsistentRead: true,
          }),
        );
        assert.deepEqual(
          left.Items!.map((i) => i.sk),
          ["TEAM"],
        );
        assert.deepEqual(await stores.teams.deletedTeams(b), []);
      }
    });

    it("refuses a channel whose write lands after the delete, leaving no secret on the tombstone", async () => {
      const { team, a } = await twoOwners();
      // The channel route found the team; the owner deletes it before the channel write.
      const racing = racingStore(
        (cmd) => cmd instanceof UpdateCommand,
        async () => assert.equal(await stores.teams.deleteTeam(team, 0, 0, as(a)), "deleted"),
      );
      assert.equal(await racing.addChannel(team, { name: "late", type: "discord" }, "ct-late"), "gone");
      assert.equal(await stores.teams.channelSecret(team, "late"), null);
      const item = await documentClient(clientConfig).send(
        new GetCommand({ TableName: tables.teams, Key: { pk: `TEAM#${team}`, sk: "TEAM" }, ConsistentRead: true }),
      );
      assert.ok(item.Item?.deleted_at);
      assert.deepEqual(item.Item?.channels, {});
    });

    /** An unclaimed team and its sign-up token, stored. */
    async function signedUp() {
      const team = newUnclaimedTeam(now);
      const { id, secret } = newToken();
      const token = {
        id,
        team: team.slug,
        name: "signup",
        secretHash: hashSecret(secret),
        createdBy: "signup",
        createdAt: now,
        expiresAt: now + 3600_000,
        revokedAt: null,
      };
      const limits = {
        ipKey: `ip-${randomBytes(4).toString("hex")}`,
        ipMax: 5,
        ipTtl: Math.floor(now / 1000) + 7200,
        cap: 1e6,
      };
      assert.equal(await stores.teams.createUnclaimedTeam(team, token, limits), "created");
      return { team, token };
    }
    const personal = { plan: "personal", limit: 10 };
    const newPerson = () => `p_${randomBytes(4).toString("hex")}`;

    it("refuses a claim that a token issued after its read would outlive, then cancels both on the next", async () => {
      const { team, token } = await signedUp();
      const late = { ...token, id: newToken().id, name: "late" };
      const racing = racingStore(
        (cmd) => cmd instanceof TransactWriteCommand,
        async () => assert.equal(await stores.tokens.issueToken(late, 50), "created"),
      );
      const p = newPerson();
      assert.equal(await racing.claimTeam(team.slug, token.id, p, personal, 10, now), "not_found");
      assert.equal((await stores.teams.getTeam(team.slug, [tokenPrincipal(token.id)]))?.plan, "unclaimed");
      assert.equal((await stores.tokens.listTokens(team.slug)).length, 2, "a refused claim cancels nothing");
      assert.equal(await racing.claimTeam(team.slug, token.id, p, personal, 10, now), "claimed");
      assert.deepEqual(await stores.tokens.listTokens(team.slug), []);
      assert.equal((await stores.tokens.getToken(late.id))?.revokedAt, now);
    });

    it("leaves the account and its token as they were when the claim's write fails", async () => {
      const { team, token } = await signedUp();
      const failing = racingStore(
        (cmd) => cmd instanceof TransactWriteCommand,
        async () => {
          throw new Error("write failed");
        },
      );
      const p = newPerson();
      await assert.rejects(failing.claimTeam(team.slug, token.id, p, personal, 10, now), /write failed/);
      assert.equal((await stores.tokens.getToken(token.id))?.revokedAt, null);
      assert.equal((await stores.teams.getTeam(team.slug, [tokenPrincipal(token.id)]))?.plan, "unclaimed");
      assert.equal(await stores.teams.getTeam(team.slug, [userPrincipal(p)]), null);
      assert.equal(await failing.claimTeam(team.slug, token.id, p, personal, 10, now), "claimed");
    });

    it("retries a claim whose billing version moved between its read and its write, keeping both writes", async () => {
      const { team, token } = await signedUp();
      const racing = racingStore(
        (cmd) => cmd instanceof TransactWriteCommand,
        async () => assert.equal(await stores.billing.setCustomer(team.slug, "cus_race"), "cus_race"),
      );
      const p = newPerson();
      assert.equal(await racing.claimTeam(team.slug, token.id, p, personal, 10, now), "claimed");
      assert.equal((await stores.tokens.getToken(token.id))?.revokedAt, now);
      const b = await stores.billing.get(team.slug);
      assert.deepEqual([b.customerId, b.basePlan, b.baseLimit, b.version], ["cus_race", "personal", 10, 2]);
      assert.equal((await stores.teams.getTeam(team.slug, [userPrincipal(p)]))?.plan, "personal");
    });
  });

  describe("personal team creation", () => {
    const fields = (s: string) => ({ slug: s, name: "Personal", plan: "personal", limit: 10 });
    const fresh = () => `u-${randomBytes(16).toString("hex")}`;

    it("creates the team with its one member, and a second create changes nothing", async () => {
      const s = fresh();
      const owner = [userPrincipal("user_9")];
      assert.equal(await stores.teams.teamExists(s), false);
      assert.equal(await stores.teams.createPersonalTeam(fields(s), owner[0]), "created");
      assert.equal(await stores.teams.teamExists(s), true);
      const t = (await stores.teams.getTeam(s, owner))!;
      assert.deepEqual(
        { plan: t.plan, limit: t.limit, revision: t.revision, monitors: t.monitors, channels: t.channels },
        { plan: "personal", limit: 10, revision: 0, monitors: [], channels: [] },
      );
      assert.deepEqual(
        (await stores.teams.listTeams(owner)).map((x) => x.slug),
        [s],
      );
      assert.equal(await stores.teams.createPersonalTeam(fields(s), owner[0]), "exists");
      assert.equal(await stores.teams.getTeam(s, me), null);
    });

    it("leaves an existing team untouched and adds no member to it", async () => {
      const intruder = [userPrincipal("user_9")];
      assert.equal(await stores.teams.createPersonalTeam(fields(slug), intruder[0]), "exists");
      assert.equal(await stores.teams.getTeam(slug, intruder), null);
      const t = (await stores.teams.getTeam(slug, me))!;
      assert.deepEqual(
        { name: t.name, plan: t.plan, limit: t.limit, channels: t.channels.map((c) => c.name) },
        { name: "Team", plan: "starter", limit: 10, channels: ["security"] },
      );
    });

    it("concurrent creates of one team: exactly one is created and the member can read it", async () => {
      const s = fresh();
      const owner = userPrincipal("user_9");
      const results = await Promise.all(
        Array.from({ length: 10 }, () => stores.teams.createPersonalTeam(fields(s), owner)),
      );
      assert.equal(results.filter((r) => r === "created").length, 1);
      assert.notEqual(await stores.teams.getTeam(s, [owner]), null);
    });
  });

  describe("team tokens", () => {
    const record = (id: string, extra: Partial<TokenRecord> = {}): TokenRecord => ({
      id,
      team: slug,
      name: `token ${id}`,
      secretHash: "ab".repeat(32),
      createdBy: "user_1",
      createdAt: 1_000,
      expiresAt: 2_000,
      revokedAt: null,
      ...extra,
    });
    const id = () => randomBytes(16).toString("hex");

    it("issues, reads consistently, lists and grants membership through token:<id>", async () => {
      const a = id();
      assert.equal(await stores.tokens.issueToken(record(a), 50), "created");
      assert.deepEqual(await stores.tokens.getToken(a), record(a));
      assert.deepEqual(await stores.tokens.listTokens(slug), [record(a)]);
      assert.ok(await stores.teams.getTeam(slug, [tokenPrincipal(a)]));
      assert.deepEqual(
        (await stores.teams.listTeams([tokenPrincipal(a)])).map((t) => t.slug),
        [slug],
      );
      assert.equal(await stores.tokens.getToken(id()), null);
    });

    it("revocation is seen by the next read and removes the membership; a second revoke is not_found", async () => {
      const a = id();
      await stores.tokens.issueToken(record(a), 50);
      assert.equal(await stores.tokens.revokeToken(slug, a, 1_500), "revoked");
      assert.equal((await stores.tokens.getToken(a))?.revokedAt, 1_500);
      assert.equal(await stores.teams.getTeam(slug, [tokenPrincipal(a)]), null);
      assert.deepEqual(await stores.tokens.listTokens(slug), []);
      assert.equal(await stores.tokens.revokeToken(slug, a, 1_600), "not_found");
      assert.equal(await stores.tokens.revokeToken(slug, id(), 1_600), "not_found");
    });

    it("a token cannot be revoked through another team", async () => {
      const other = `t-${randomBytes(4).toString("hex")}`;
      await stores.teams.putTeam({ slug: other, name: "Other", plan: "starter", limit: 10 });
      const a = id();
      await stores.tokens.issueToken(record(a), 50);
      assert.equal(await stores.tokens.revokeToken(other, a, 1_500), "not_found");
      assert.equal((await stores.tokens.getToken(a))?.revokedAt, null);
    });

    it("the live-token cap holds under concurrent issues, and a revoke frees a slot", async () => {
      const ids = Array.from({ length: 8 }, id);
      const outcomes = await Promise.all(ids.map((x) => stores.tokens.issueToken(record(x), 5)));
      assert.equal(outcomes.filter((o) => o === "created").length, 5);
      assert.equal(outcomes.filter((o) => o === "limit").length, 3);
      const live = await stores.tokens.listTokens(slug);
      assert.equal(live.length, 5);
      // A refused issue leaves nothing behind.
      for (const [i, o] of outcomes.entries()) {
        if (o === "limit") assert.equal(await stores.tokens.getToken(ids[i]), null);
      }
      assert.equal(await stores.tokens.revokeToken(slug, live[0].id, 1_500), "revoked");
      assert.equal(await stores.tokens.issueToken(record(id()), 5), "created");
      assert.equal(await stores.tokens.issueToken(record(id()), 5), "limit");
    });

    it("team tokens verify against the store and stop at once when revoked", async () => {
      const tok = newToken();
      const r = record(tok.id, {
        secretHash: hashSecret(tok.secret),
        expiresAt: Date.now() + 60_000,
      });
      await stores.tokens.issueToken(r, 50);
      const v = new TeamTokenVerifier(stores.tokens);
      assert.deepEqual(await v.verify(tok.value), {
        id: tokenPrincipal(tok.id),
        email: "",
        principals: [tokenPrincipal(tok.id)],
      });
      await stores.tokens.revokeToken(slug, tok.id, Date.now());
      assert.equal(await v.verify(tok.value), null);
    });
  });

  describe("channels", () => {
    it("a duplicate name is refused and the secret is stored as given", async () => {
      assert.equal(await stores.teams.addChannel(slug, { name: "security", type: "slack" }, "other"), "exists");
      assert.equal(await stores.teams.channelSecret(slug, "security"), "ct-security");
      assert.equal(await stores.teams.channelSecret(slug, "nope"), null);
    });

    it("the alert path's routing read returns the monitor's channels with ciphertext only", async () => {
      await stores.teams.addChannel(slug, { name: "ops", type: "discord" }, "ct-ops");
      await stores.teams.applyMonitors(slug, 0, [M("A", { channels: ["ops", "security"] })]);
      assert.deepEqual(await stores.teams.monitorRoutes(slug, "A"), [
        { name: "ops", type: "discord", secret: "ct-ops" },
        { name: "security", type: "discord", secret: "ct-security" },
      ]);
      assert.equal(await stores.teams.monitorRoutes(slug, "B"), null);
      assert.equal(await stores.teams.monitorRoutes(`${slug}-none`, "A"), null);
    });

    it("names with dots and dashes work as map keys", async () => {
      assert.equal(await stores.teams.addChannel(slug, { name: "ops.alerts-1", type: "webhook" }, "ct"), "created");
      assert.equal(await stores.teams.deleteChannel(slug, "ops.alerts-1"), "deleted");
    });

    it("delete is refused while a monitor names the channel, and not_found when absent", async () => {
      await stores.teams.applyMonitors(slug, 0, [M("A")]);
      assert.equal(await stores.teams.deleteChannel(slug, "security"), "in_use");
      assert.equal(await stores.teams.deleteChannel(slug, "missing"), "not_found");
      await stores.teams.applyMonitors(slug, 1, []);
      assert.equal(await stores.teams.deleteChannel(slug, "security"), "deleted");
      assert.deepEqual((await stores.teams.getTeam(slug, me))!.channels, []);
    });
  });

  describe("test alert sends", () => {
    testSendStoreTests(() => stores);

    it("keeps the window's counter item until an hour after the window ends", async () => {
      const at = Date.parse("2026-12-21T10:00:30Z");
      assert.equal(await stores.teams.takeTestSend(slug, at, 5), true);
      const window = Math.floor(at / 60_000);
      const item = (
        await documentClient(clientConfig).send(
          new GetCommand({ TableName: tables.teams, Key: { pk: `TESTSEND#${slug}`, sk: `WINDOW#${window}` } }),
        )
      ).Item!;
      assert.equal(item.count, 1);
      assert.equal(item.ttl, Date.parse("2026-12-21T11:01:00Z") / 1000);
    });
  });

  describe("apply", () => {
    it("is a conditional write on the revision", async () => {
      const ok = await stores.teams.applyMonitors(slug, 0, [M("A")]);
      assert.ok(ok.ok);
      assert.equal(ok.team.revision, 1);
      assert.deepEqual(ok.team.monitors, [M("A")]);
      assert.deepEqual(await stores.teams.applyMonitors(slug, 0, [M("B")]), { ok: false, reason: "stale", current: 1 });
      assert.deepEqual(
        (await stores.teams.getTeam(slug, me))!.monitors.map((m) => m.name),
        ["A"],
      );
    });

    it("concurrent applies on one revision: exactly one wins", async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) => stores.teams.applyMonitors(slug, 0, [M(`m${i}`)])),
      );
      assert.equal(results.filter((r) => r.ok).length, 1);
      assert.ok(results.filter((r) => !r.ok).every((r) => !r.ok && r.reason === "stale"));
      assert.equal((await stores.teams.getTeam(slug, me))!.revision, 1);
    });

    it("refuses a set naming a channel deleted since validation", async () => {
      await stores.teams.addChannel(slug, { name: "ops", type: "slack" }, "ct");
      await stores.teams.deleteChannel(slug, "ops");
      const r = await stores.teams.applyMonitors(slug, 0, [M("A", { channels: ["ops", "security"] })]);
      assert.equal(r.ok, false);
      assert.equal(!r.ok && r.reason, "missing_channel");
      assert.equal((await stores.teams.getTeam(slug, me))!.revision, 0);
    });

    it("refuses a set too large for one item", async () => {
      const big = "x".repeat(2000);
      const many = Array.from({ length: Math.ceil(MAX_MONITOR_SET_BYTES / 2000) + 1 }, (_, i) =>
        M(`m${i}`, { expression: big }),
      );
      assert.deepEqual(await stores.teams.applyMonitors(slug, 0, many), { ok: false, reason: "too_large" });
    });

    it("a check, a null limit and decimals round-trip exactly", async () => {
      const m = M("A", {
        check: {
          type: "depeg",
          pool: "0x0000000000000000000000000000000000000002",
          token0_decimals: 6,
          token1_decimals: 18,
          warn_band: [0.99, 1.01],
          critical_band: [0.95, 1.05],
          feeds: ["0x0000000000000000000000000000000000000003", "0x0000000000000000000000000000000000000004"],
        },
      });
      const r = await stores.teams.applyMonitors(slug, 0, [m]);
      assert.ok(r.ok);
      assert.deepEqual((await stores.teams.getTeam(slug, me))!.monitors, [m]);
    });
  });

  describe("function declarations and compile status", () => {
    const FN = "function sweep(address token, address to)";

    const address = () => `0x${randomBytes(20).toString("hex")}`;
    const calls = (name: string, at: string, functions = [FN]) =>
      M(name, { address: at, events: undefined, functions, channels: [] });
    /** The index entries the set changes, with this team's declarations in them, as apply writes them. */
    const sharedFor = async (team: string, before: Monitor[], after: Monitor[]) =>
      withTeamFunctions(await stores.teams.sharedFunctions(changedFunctionAddresses(before, after)), team, after);

    it("writes a team's declarations to the index with its monitors, and reads them back by key", async () => {
      const at = address();
      const [empty] = await stores.teams.sharedFunctions([{ network: "ethereum_mainnet", address: at }]);
      assert.deepEqual(empty, { network: "ethereum_mainnet", address: at, version: 0, declarations: {} });
      const next = [calls("Calls", at)];
      const r = await stores.teams.applyMonitors(slug, 0, next, await sharedFor(slug, [], next));
      assert.ok(r.ok);
      assert.equal(r.team.revision, 1);
      assert.deepEqual(r.team.monitors, JSON.parse(JSON.stringify(next)));
      const [entry] = await stores.teams.sharedFunctions([{ network: "ethereum_mainnet", address: at }]);
      assert.equal(entry.version, 1);
      assert.deepEqual(entry.declarations, { "sweep(address,address) token,to": { text: FN, teams: [slug] } });
      // Deleting the monitor releases the declaration; the entry stays as a tombstone at the next version.
      const gone = await stores.teams.applyMonitors(slug, 1, [], await sharedFor(slug, next, []));
      assert.ok(gone.ok);
      const [tombstone] = await stores.teams.sharedFunctions([{ network: "ethereum_mainnet", address: at }]);
      assert.deepEqual([tombstone.version, tombstone.declarations], [2, {}]);
    });

    it("never reuses a version: a stale apply cannot overwrite an entry deleted and recreated since it read", async () => {
      const at = address();
      const other = `o-${randomBytes(4).toString("hex")}`;
      await stores.teams.putTeam({ slug: other, name: "Other", plan: "starter", limit: 10 });
      const mine = [calls("Calls", at)];
      assert.ok((await stores.teams.applyMonitors(slug, 0, mine, await sharedFor(slug, [], mine))).ok);
      // The other team reads the entry at version 1 and stalls.
      const theirs = [calls("Calls", at, ["function sweep(address a, address b)"])];
      const stale = await sharedFor(other, [], theirs);
      assert.equal(stale[0].version, 1);
      // This team deletes its monitor, then creates it again.
      assert.ok((await stores.teams.applyMonitors(slug, 1, [], await sharedFor(slug, mine, []))).ok);
      assert.ok((await stores.teams.applyMonitors(slug, 2, mine, await sharedFor(slug, [], mine))).ok);
      assert.deepEqual(await stores.teams.applyMonitors(other, 0, theirs, stale), { ok: false, reason: "contended" });
      const [entry] = await stores.teams.sharedFunctions([{ network: "ethereum_mainnet", address: at }]);
      assert.equal(entry.version, 3);
      assert.deepEqual(
        Object.entries(entry.declarations).map(([k, d]) => [k, d.teams]),
        [["sweep(address,address) token,to", [slug]]],
      );
    });

    it("an index entry's size bound is an upper bound on its stored item", async () => {
      const at = address();
      const fns = Array.from({ length: 16 }, (_, i) => `function f${i}(uint256 ${"p".repeat(200)})`);
      const mine = [calls("Calls", at, fns)];
      const [entry] = await sharedFor(slug, [], mine);
      assert.ok((await stores.teams.applyMonitors(slug, 0, mine, [entry])).ok);
      const item = await documentClient(clientConfig).send(
        new GetCommand({ TableName: tables.teams, Key: { pk: `FUNCTIONS#ethereum_mainnet#${at}`, sk: "FUNCTIONS" } }),
      );
      const stored = Object.entries(item.Item!).reduce(
        (n, [k, v]) => n + Buffer.byteLength(k) + Buffer.byteLength(String(v)),
        0,
      );
      assert.ok(sharedEntryBytes(entry) >= stored, `${sharedEntryBytes(entry)} < ${stored}`);
    });

    it("admits only one of two applies that read the same entry; the other writes nothing", async () => {
      const at = address();
      const other = `o-${randomBytes(4).toString("hex")}`;
      await stores.teams.putTeam({ slug: other, name: "Other", plan: "starter", limit: 10 });
      await stores.teams.addMember(other, me[0]);
      const mine = [calls("Calls", at)];
      const theirs = [calls("Calls", at, ["function sweep(address a, address b)"])];
      // Both read the entry at version 0 before either writes.
      const [a, b] = [await sharedFor(slug, [], mine), await sharedFor(other, [], theirs)];
      assert.ok((await stores.teams.applyMonitors(slug, 0, mine, a)).ok);
      assert.deepEqual(await stores.teams.applyMonitors(other, 0, theirs, b), { ok: false, reason: "contended" });
      assert.equal((await stores.teams.getTeam(other, me))?.revision, 0);
      const [entry] = await stores.teams.sharedFunctions([{ network: "ethereum_mainnet", address: at }]);
      assert.deepEqual(
        Object.values(entry.declarations).map((d) => d.teams),
        [[slug]],
      );
      // A stale team revision is still reported as stale, not as contention.
      assert.deepEqual(await stores.teams.applyMonitors(slug, 0, mine, await sharedFor(slug, [], mine)), {
        ok: false,
        reason: "stale",
        current: 1,
      });
    });

    it("builds the index from monitors stored before it, fencing function changes until it has", async () => {
      // Its own tables: the shared ones already carry the marker.
      const suffix = randomBytes(4).toString("hex");
      const fresh = { teams: `teams-${suffix}`, plans: `plans-${suffix}`, alerts: `alerts-${suffix}` };
      await createTables(new DynamoDBClient(clientConfig), fresh);
      const teams = new DynamoStores(documentClient(clientConfig), fresh).teams;
      const at = address();
      const [a, b] = [`a-${suffix}`, `b-${suffix}`];
      for (const t of [a, b]) await teams.putTeam({ slug: t, name: t, plan: "starter", limit: 10 });
      // Monitors stored before the index: applies that write no index entry still work.
      assert.ok((await teams.applyMonitors(a, 0, [calls("Calls", at)])).ok);
      assert.ok(
        (
          await teams.applyMonitors(b, 0, [
            calls("Calls", at),
            M("Events", { channels: [] }),
            { ...calls("Off", address(), ["function pause()"]), enabled: false },
          ])
        ).ok,
      );
      // An apply that changes an entry is fenced until the build has run, and writes nothing.
      assert.equal(await teams.functionsIndexed(), false);
      const more = [calls("Calls", at), calls("More", address(), ["function pause()"])];
      const entries = withTeamFunctions(await teams.sharedFunctions(changedFunctionAddresses([], more)), a, more);
      assert.deepEqual(await teams.applyMonitors(a, 1, more, entries), { ok: false, reason: "unindexed" });

      assert.equal(await teams.indexStoredFunctions(), 1);
      assert.equal(await teams.functionsIndexed(), true);
      const [entry] = await teams.sharedFunctions([{ network: "ethereum_mainnet", address: at }]);
      assert.deepEqual(entry.declarations["sweep(address,address) token,to"].teams, [a, b].sort());
      // Once built, apply maintains it; a second build would union from a stale scan, so it refuses.
      await assert.rejects(teams.indexStoredFunctions(), /already built/);
      const fresher = withTeamFunctions(await teams.sharedFunctions(changedFunctionAddresses([], more)), a, more);
      assert.ok((await teams.applyMonitors(a, 1, more, fresher)).ok);
    });

    describe("concurrent index builds", () => {
      /** A fresh table holding one team's function monitor on `at`, not yet indexed. */
      async function unindexed() {
        const suffix = randomBytes(4).toString("hex");
        const fresh = { teams: `teams-${suffix}`, plans: `plans-${suffix}`, alerts: `alerts-${suffix}` };
        await createTables(new DynamoDBClient(clientConfig), fresh);
        const db = documentClient(clientConfig);
        const teams = new DynamoStores(db, fresh).teams;
        const team = `a-${suffix}`;
        const at = address();
        await teams.putTeam({ slug: team, name: team, plan: "starter", limit: 10 });
        assert.ok((await teams.applyMonitors(team, 0, [calls("Calls", at)])).ok);
        const key = { network: "ethereum_mainnet", address: at };
        const holders = async () =>
          Object.values((await teams.sharedFunctions([key]))[0].declarations).flatMap((d) => d.teams);
        return { db, fresh, teams, team, at, key, holders };
      }

      it("a lagging build cannot restore a declaration released after another build opened the index", async () => {
        const { teams, team, at, holders } = await unindexed();
        let refused: unknown;
        const lagging = teams.indexStoredFunctions({
          afterScan: async () => {
            // A second build cannot start while the first holds the lock...
            refused = await teams.indexStoredFunctions().catch((e: Error) => e.message);
            // ...until it takes the lock over, as for a crashed build, and finishes.
            assert.equal(await teams.indexStoredFunctions({ takeover: true }), 1);
            // The index is open: the team releases its declaration.
            const gone = withTeamFunctions(
              await teams.sharedFunctions(changedFunctionAddresses([calls("Calls", at)], [])),
              team,
              [],
            );
            assert.ok((await teams.applyMonitors(team, 1, [], gone)).ok);
          },
        });
        await assert.rejects(lagging, /lost its lock or another build finished first/);
        assert.match(String(refused), /another index build holds the lock/);
        assert.deepEqual(await holders(), []);
      });

      it("each build write requires its own lock, even with no marker written yet", async () => {
        const { teams, holders } = await unindexed();
        const lagging = teams.indexStoredFunctions({
          afterScan: async () => {
            // A later build takes the lock over, then stops before writing anything.
            await assert.rejects(
              teams.indexStoredFunctions({
                takeover: true,
                afterScan: async () => {
                  throw new Error("crashed");
                },
              }),
              /crashed/,
            );
          },
        });
        await assert.rejects(lagging, /lost its lock/);
        assert.deepEqual(await holders(), []);
        assert.equal(await teams.functionsIndexed(), false);
      });

      it("each build write requires the marker's absence, even under its own lock", async () => {
        const { db, fresh, teams, holders } = await unindexed();
        const lagging = teams.indexStoredFunctions({
          afterScan: async () => {
            await db.send(new PutCommand({ TableName: fresh.teams, Item: { pk: "FUNCTIONS", sk: "INDEXED" } }));
          },
        });
        await assert.rejects(lagging, /another build finished first/);
        assert.deepEqual(await holders(), []);
      });
    });

    it("an apply's transaction stays inside DynamoDB's item-count and byte limits", () => {
      assert.ok(MAX_SHARED_FUNCTION_ENTRIES_PER_APPLY + 2 <= 100);
      const worst = TEAM_ITEM_WORST_CASE_BYTES + 1024 + MAX_SHARED_FUNCTION_ENTRIES_PER_APPLY * MAX_SHARED_ENTRY_BYTES;
      assert.ok(worst <= DYNAMODB_TRANSACTION_BYTES - 256 * 1024, String(worst));
      assert.ok(MAX_SHARED_ENTRY_BYTES <= DYNAMODB_ITEM_BYTES / 4);
    });

    it("keeps one engine status per network, which the team scans never see", async () => {
      const network = `net-${randomBytes(4).toString("hex")}`;
      const status = parseEngineStatus(readFileSync("test/fixtures/engine-status.json", "utf8"));
      assert.equal(await stores.engineStatus.get(network), null);
      await stores.engineStatus.put({ network, relayedAt: 1, status });
      await stores.engineStatus.put({
        network,
        relayedAt: 2,
        status: { ...status, written_at: "2026-12-03T18:43:23Z" },
      });
      const got = await stores.engineStatus.get(network);
      assert.equal(got?.relayedAt, 2);
      assert.equal(got?.status.written_at, "2026-12-03T18:43:23Z");
      assert.deepEqual(got?.status.monitors, status.monitors);
      const scanned = await new DynamoTeamRulesSource(documentClient(clientConfig), tables.teams).teamRules();
      assert.ok(scanned.every((t) => !t.slug.startsWith("ENGINE")));
    });

    it("replaces a network's compile records, and leaves the team items to everyone else", async () => {
      const network = `net-${randomBytes(4).toString("hex")}`;
      const record = (revision: number) => ({
        version: "v3",
        revision,
        errors: [{ monitor: "A", reason: "r".repeat(MAX_COMPILE_REASON + 5) }],
      });
      await stores.compileStatus.replace(network, new Map([[slug, record(1)]]));
      const got = await stores.compileStatus.get(slug, network);
      assert.equal(got?.revision, 1);
      assert.deepEqual([got?.omitted, got?.teamWide], [["A"], false]);
      assert.equal(got?.errors[0].reason.length, MAX_COMPILE_REASON);
      assert.equal(await stores.compileStatus.get(slug, "other-network"), null);
      assert.equal(got?.compiledAt, undefined, "a record written without compiledAt reads without it");
      await stores.compileStatus.replace(
        network,
        new Map([[slug, { ...record(1), compiledAt: "2026-12-20T09:30:00.000Z" }]]),
      );
      assert.equal((await stores.compileStatus.get(slug, network))?.compiledAt, "2026-12-20T09:30:00.000Z");
      // The fenced write keeps compiledAt too.
      await stores.compileStatus.replace(
        network,
        new Map([[slug, { ...record(1), compiledAt: "2026-12-21T09:30:00.000Z" }]]),
        { version: "v3", teams: new Map([[slug, 1]]) },
      );
      assert.equal((await stores.compileStatus.get(slug, network))?.compiledAt, "2026-12-21T09:30:00.000Z");
      // The team item, its members and the compiler's scan are unaffected by the record.
      assert.equal((await stores.teams.getTeam(slug, me))?.slug, slug);
      const scanned = await new DynamoTeamRulesSource(documentClient(clientConfig), tables.teams).teamRules();
      assert.equal(scanned.filter((t) => t.slug === slug).length, 1);

      const many = new Map(Array.from({ length: 30 }, (_, i) => [`${slug}-${i}`, record(i)]));
      await stores.compileStatus.replace(network, many);
      assert.equal(await stores.compileStatus.get(slug, network), null);
      assert.equal((await stores.compileStatus.get(`${slug}-29`, network))?.revision, 29);
      await stores.compileStatus.replace(network, new Map());
      assert.equal(await stores.compileStatus.get(`${slug}-0`, network), null);
    });

    it("orders fenced compile-record writes by version, then team revision, so a late write changes nothing", async () => {
      const network = `net-${randomBytes(4).toString("hex")}`;
      const [a, b, gone] = [`${slug}-a`, `${slug}-b`, `${slug}-gone`];
      const errs = (version: string, revision = 1) => ({
        version,
        revision,
        errors: [{ monitor: "M", reason: version }],
      });
      const teams = (ra = 1, rb = 1) =>
        new Map([
          [a, ra],
          [b, rb],
        ]);
      // Unfenced records from before fencing count as oldest.
      await stores.compileStatus.replace(network, new Map([[gone, errs("v1")]]));
      await stores.compileStatus.replace(network, new Map([[a, errs("v3")]]), { version: "v3", teams: teams() });
      assert.equal((await stores.compileStatus.get(a, network))?.version, "v3");
      assert.equal(await stores.compileStatus.get(b, network), null, "a cleared marker reads as no record");
      assert.equal(await stores.compileStatus.get(gone, network), null, "a team v3 did not compile is removed");
      // v2's statuses arrive after v3's: neither its record for b nor its record for a replaces v3's.
      const v2 = new Map([
        [a, errs("v2")],
        [b, errs("v2")],
      ]);
      await stores.compileStatus.replace(network, v2, { version: "v2", teams: teams() });
      assert.equal((await stores.compileStatus.get(a, network))?.version, "v3");
      assert.equal(await stores.compileStatus.get(b, network), null);
      // The same version and revision may write again (a retry with the same inputs).
      await stores.compileStatus.replace(network, new Map([[a, errs("v3")]]), { version: "v3", teams: teams() });
      assert.equal((await stores.compileStatus.get(a, network))?.version, "v3");
      // Within one version, the write that read the newer team revision wins, whichever lands last: a record over a
      // record, and a cleared marker over a record and back.
      await stores.compileStatus.replace(network, new Map([[a, errs("v3", 2)]]), { version: "v3", teams: teams(2) });
      await stores.compileStatus.replace(network, new Map(), { version: "v3", teams: teams(1) });
      assert.equal((await stores.compileStatus.get(a, network))?.revision, 2, "an older revision's marker loses");
      await stores.compileStatus.replace(network, new Map(), { version: "v3", teams: teams(3, 3) });
      await stores.compileStatus.replace(
        network,
        new Map([
          [a, errs("v3", 2)],
          [b, errs("v3", 2)],
        ]),
        {
          version: "v3",
          teams: teams(2, 2),
        },
      );
      assert.equal(await stores.compileStatus.get(a, network), null, "an older revision's record loses to a marker");
      assert.equal(await stores.compileStatus.get(b, network), null);
      // A newer version replaces any revision.
      await stores.compileStatus.replace(network, new Map([[b, errs("v4")]]), { version: "v4", teams: teams() });
      assert.equal(await stores.compileStatus.get(a, network), null);
      assert.equal((await stores.compileStatus.get(b, network))?.version, "v4");
    });

    it("keeps the compiler's remembered engine rejections apart from the compile records, and writes them only at the revision read", async () => {
      const network = `net-${randomBytes(4).toString("hex")}`;
      const rejections = new DynamoRejectionStore(documentClient(clientConfig), tables.teams);
      assert.deepEqual(await rejections.get(network), { rejections: [], statusVersion: null, rev: 0 });
      const r = {
        team: slug,
        monitor: "A",
        fingerprint: "f".repeat(64),
        engineVersion: "1.7.0",
        rulesVersion: "v20",
        since: "2026-12-07T19:02:01Z",
        detail: "its expression is invalid: uint160",
      };
      assert.equal(await rejections.put(network, { rejections: [r], statusVersion: null }, 0), 1);
      // A second writer that read before the first wrote loses, and the first write stands.
      await assert.rejects(rejections.put(network, { rejections: [], statusVersion: null }, 0), RejectionConflict);
      // The compile records live in the same partition; replacing them never deletes the rejections.
      await stores.compileStatus.replace(network, new Map([[slug, { version: "v21", revision: 1, errors: [] }]]));
      await stores.compileStatus.replace(network, new Map());
      assert.deepEqual(await rejections.get(network), { rejections: [r], statusVersion: null, rev: 1 });
      assert.equal(await rejections.put(network, { rejections: [], statusVersion: "v21" }, 1), 2);
      await assert.rejects(rejections.put(network, { rejections: [r], statusVersion: "v21" }, 1), RejectionConflict);
      assert.deepEqual(await rejections.get(network), { rejections: [], statusVersion: "v21", rev: 2 });
      // The status format round-trips, so the scheduled run sees the migration as done.
      assert.equal(await rejections.put(network, { rejections: [], statusVersion: "v21", statusFormat: 2 }, 2), 3);
      assert.deepEqual(await rejections.get(network), {
        rejections: [],
        statusVersion: "v21",
        statusFormat: 2,
        rev: 3,
      });
    });
  });

  describe("feedback", () => {
    const at = Date.parse("2026-12-08T10:00:00Z");
    const record = (n: number, extra: Partial<FeedbackRecord> = {}): FeedbackRecord => ({
      id: randomBytes(16).toString("hex"),
      team: slug,
      type: "bug",
      message: `report ${n}\nsecond line`,
      context: { monitor: "Bridge paused", client: "dalmatian-cli" },
      submittedBy: "user_1",
      email: "dev@example.com",
      createdAt: at + n,
      ...extra,
    });
    const db = documentClient(clientConfig);
    const get = async (sk: string) =>
      (await db.send(new GetCommand({ TableName: tables.teams, Key: { pk: `FEEDBACK#${slug}`, sk } }))).Item;
    const submissionSk = (r: FeedbackRecord) => `SUBMISSION#${new Date(r.createdAt).toISOString()}#${r.id}`;

    it("stores a submission with its TTL, and counts the team's UTC day up to the limit, concurrently", async () => {
      const first = record(0);
      assert.equal(await stores.feedback.submit(first, 3), "stored");
      const db = documentClient(clientConfig);
      const item = (
        await db.send(
          new GetCommand({
            TableName: tables.teams,
            Key: { pk: `FEEDBACK#${slug}`, sk: `SUBMISSION#${new Date(first.createdAt).toISOString()}#${first.id}` },
          }),
        )
      ).Item!;
      assert.equal(item.message, first.message);
      assert.deepEqual(item.context, first.context);
      assert.equal(item.submitted_by, "user_1");
      assert.equal(item.ttl, Math.floor(first.createdAt / 1000) + FEEDBACK_RETENTION_DAYS * 86_400);

      // Two more fit; of four racing for them, exactly two are stored.
      const results = await Promise.all([1, 2, 3, 4].map((n) => stores.feedback.submit(record(n), 3)));
      assert.deepEqual(results.filter((r) => r === "stored").length, 2);
      assert.deepEqual(results.filter((r) => r === "limit").length, 2);
      const day = (
        await db.send(
          new GetCommand({ TableName: tables.teams, Key: { pk: `FEEDBACK#${slug}`, sk: "DAY#2026-12-08" } }),
        )
      ).Item!;
      assert.equal(day.count, 3);
      assert.equal(day.ttl, Math.floor(Date.parse("2026-12-10T00:00:00Z") / 1000));

      // The next UTC day starts a new count.
      assert.equal(
        await stores.feedback.submit(record(0, { createdAt: Date.parse("2026-12-09T00:00:00Z") }), 3),
        "stored",
      );
    });

    it("stores a gap without a TTL and counts gaps on their own day counter, concurrently", async () => {
      const first = record(0, { type: "gap" });
      assert.equal(await stores.feedback.submitGap(first), 1);
      const item = (await get(submissionSk(first)))!;
      assert.equal(item.type, "gap");
      assert.equal(item.message, first.message);
      assert.equal(item.ttl, undefined);
      const counts = await Promise.all([1, 2, 3, 4].map((n) => stores.feedback.submitGap(record(n, { type: "gap" }))));
      assert.deepEqual([...counts].sort(), [2, 3, 4, 5]);
      const day = (await get("GAPDAY#2026-12-08"))!;
      assert.equal(day.count, 5);
      assert.equal(day.ttl, Date.parse("2026-12-08") / 1000 + 2 * 86_400);
      assert.equal(await get("DAY#2026-12-08"), undefined); // gaps leave the feedback counter alone
    });

    // Account deletion: the person's own submissions in a team they leave, or all of a team's.
    it("deleteSubmissions deletes only the given person's submissions, or every one with null, and no counters", async () => {
      const other = `${slug}-other`;
      /** "submitted_by:message" of each submission stored for the team, sorted. */
      const subs = async (team: string) => {
        const out = await db.send(
          new QueryCommand({
            TableName: tables.teams,
            KeyConditionExpression: "pk = :pk AND begins_with(sk, :s)",
            ExpressionAttributeValues: { ":pk": `FEEDBACK#${team}`, ":s": "SUBMISSION#" },
            ConsistentRead: true,
          }),
        );
        const items = out.Items ?? [];
        return items.map((i) => `${i.submitted_by}:${i.message}`).sort();
      };
      const by = (n: number, who: string, extra: Partial<FeedbackRecord> = {}) =>
        record(n, { submittedBy: who, message: `m${n}`, ...extra });
      assert.equal(await stores.feedback.submit(by(0, "user_1"), 50), "stored");
      assert.equal(await stores.feedback.submit(by(1, "user_2"), 50), "stored");
      assert.equal(await stores.feedback.submitGap(by(2, "user_1", { type: "gap" })), 1);
      // More than one batch of 25, so the paging and batching are exercised.
      for (let n = 3; n < 33; n++) await stores.feedback.submitGap(by(n, "user_2", { type: "gap" }));
      assert.equal(await stores.feedback.submit(by(40, "user_1", { team: other }), 50), "stored");

      assert.equal(await stores.feedback.deleteSubmissions(slug, "user_1"), 2);
      const left = await subs(slug);
      assert.equal(left.length, 31);
      assert.ok(left.every((s) => s.startsWith("user_2:")));
      assert.equal(await stores.feedback.deleteSubmissions(slug, null), 31);
      assert.deepEqual(await subs(slug), []);
      // The day counters are not submissions, and another team's submissions stay.
      assert.ok(await get("DAY#2026-12-08"));
      assert.deepEqual(await subs(other), ["user_1:m40"]);
    });

    it("a gap put again, as an SDK retry after a lost response does, is not refused", async () => {
      const gap = record(0, { type: "gap" });
      assert.equal(await stores.feedback.submitGap(gap), 1);
      assert.equal(await stores.feedback.submitGap(gap), 2);
    });

    it("a gap stays stored when its day count fails, and submitGap answers the error", async () => {
      const throttled = new Error("throttled");
      const failing = {
        send: (cmd: unknown) => (cmd instanceof UpdateCommand ? Promise.reject(throttled) : db.send(cmd as never)),
      } as unknown as DynamoDBDocumentClient;
      const gap = record(0, { type: "gap" });
      assert.deepEqual(await new DynamoFeedbackStore(failing, tables.teams).submitGap(gap), { failed: throttled });
      assert.equal((await get(submissionSk(gap)))?.id, gap.id);
    });
  });

  describe("bulk delete", () => {
    /** Pages of two keys, `pages` for the team's partition and none for the other; the write answers are given. */
    const stub = (pages: number, unprocessed: (call: number) => number) => {
      const starts: unknown[] = [];
      const deleted: string[] = [];
      let writes = 0;
      const db = {
        send: async (cmd: any) => {
          const { input } = cmd;
          if (cmd instanceof QueryCommand) {
            if (String(input.ExpressionAttributeValues![":t"]).startsWith("last#")) return { Items: [] };
            starts.push(input.ExclusiveStartKey);
            const page = (input.ExclusiveStartKey as { page: number } | undefined)?.page ?? 0;
            const Items = [0, 1].map((i) => ({ team: "t", sk: `${page}-${i}` }));
            return { Items, ...(page + 1 < pages ? { LastEvaluatedKey: { page: page + 1 } } : {}) };
          }
          const requests: any[] = input.RequestItems!.alerts;
          const keep = Math.min(unprocessed(++writes), requests.length);
          deleted.push(...requests.slice(keep).map((r) => r.DeleteRequest.Key.sk));
          return { UnprocessedItems: keep ? { alerts: requests.slice(0, keep) } : {} };
        },
      } as unknown as DynamoDBDocumentClient;
      const waits: number[] = [];
      const store = new DynamoAlertStore(db, "alerts", async (ms) => void waits.push(ms));
      return { store, starts, deleted, waits };
    };

    it("reads every page", async () => {
      const s = stub(3, () => 0);
      assert.equal(await s.store.deleteAll("t"), 6);
      assert.deepEqual(s.starts, [undefined, { page: 1 }, { page: 2 }]);
      assert.deepEqual(s.deleted, ["0-0", "0-1", "1-0", "1-1", "2-0", "2-1"]);
      assert.deepEqual(s.waits, []);
    });

    it("sends the keys DynamoDB left unprocessed again, after a wait", async () => {
      const s = stub(1, (call) => (call === 1 ? 2 : call === 2 ? 1 : 0));
      assert.equal(await s.store.deleteAll("t"), 2);
      assert.deepEqual(s.deleted.sort(), ["0-0", "0-1"]);
      assert.equal(s.waits.length, 2);
      assert.ok(s.waits[1] >= 50 && s.waits.every((w) => w > 0));
    });

    it("fails, rather than count them as deleted, when keys stay unprocessed", async () => {
      const s = stub(2, () => 1);
      await assert.rejects(s.store.deleteAll("t"), /still unprocessed after 8/);
      assert.equal(s.starts.length, 1);
    });
  });

  describe("plans", () => {
    it("round-trips and dies at its expiry even before TTL deletes it", async () => {
      const now = Date.now();
      const plan = { id: randomBytes(8).toString("hex"), caller: "user_1", team: slug, baseRevision: 3, listKey: "k" };
      await stores.plans.put({ ...plan, expiresAt: now + 60_000 });
      const got = await stores.plans.get(plan.id, now);
      assert.deepEqual({ ...got, expiresAt: undefined }, { ...plan, expiresAt: undefined });
      assert.equal(await stores.plans.get(plan.id, now + 61_000), null);
      assert.equal(await stores.plans.get("unknown", now), null);
    });
  });

  describe("alert history", () => {
    it("lists newest first, filters by monitor and since, and caps the count", async () => {
      const now = Date.now();
      for (const a of [
        alert("1", "A", 30 * H, now),
        alert("2", "B", 2 * H, now),
        alert("3", "A", H, now),
        alert("4", "A", 72 * H, now),
      ])
        await stores.alerts.record(slug, a);
      const ids = async (o: { monitor?: string; since?: number; limit?: number }) =>
        (await stores.alerts.list(slug, { limit: 1000, ...o })).map((a) => a.id);
      assert.deepEqual(await ids({}), ["3", "2", "1", "4"]);
      assert.deepEqual(await ids({ monitor: "A" }), ["3", "1", "4"]);
      assert.deepEqual(await ids({ since: now - 24 * H }), ["3", "2"]);
      assert.deepEqual(await ids({ since: now - 48 * H, monitor: "A" }), ["3", "1"]);
      assert.deepEqual(await ids({ limit: 2 }), ["3", "2"]);
      assert.deepEqual(await stores.alerts.list("other-team", { limit: 10 }), []);
    });

    it("summarises the last 24 hours and the latest alert per monitor", async () => {
      const now = Date.now();
      const seeded = [alert("1", "A", 2 * H, now), alert("2", "A", 30 * H, now), alert("3", "A", H, now)];
      for (const a of [...seeded, alert("4", "B", 50 * H, now)]) await stores.alerts.record(slug, a);
      const s = await stores.alerts.summary(slug, ["A", "B", "C"], now);
      assert.deepEqual(s.get("A"), { lastAlertAt: seeded[2].at, alerts24h: 2 });
      assert.deepEqual(s.get("B"), { lastAlertAt: new Date(now - 50 * H).toISOString(), alerts24h: 0 });
      assert.deepEqual(s.get("C"), { lastAlertAt: null, alerts24h: 0 });
    });

    it("deleteAll deletes every alert of the team, past one batch, and no other team's", async () => {
      const now = Date.now();
      for (let n = 0; n < 30; n++) await stores.alerts.record(slug, alert(`d${n}`, n % 2 ? "A" : "B", n * H, now));
      const other = `${slug}-other`;
      await stores.alerts.record(other, alert("keep", "A", H, now));
      assert.equal(await stores.alerts.deleteAll(slug), 30);
      assert.deepEqual(await stores.alerts.list(slug, { limit: 1000 }), []);
      const kept = await stores.alerts.list(other, { limit: 10 });
      assert.deepEqual(
        kept.map((a) => a.id),
        ["keep"],
      );
      assert.equal(await stores.alerts.deleteAll(slug), 0);
    });

    it("deleteAll ends after a page once told to stop, and the next call deletes the rest", async () => {
      const now = Date.now();
      const big = { summary: "x".repeat(100_000) };
      // More than one 1 MB page.
      for (let n = 0; n < 12; n++) await stores.alerts.record(slug, { ...alert(`p${n}`, "A", n * H, now), ...big });
      await stores.alerts.recordLastAlert(slug, "A", new Date(now).toISOString());
      const first = await stores.alerts.deleteAll(slug, () => true);
      assert.ok(first > 0 && first < 12, `${first} deleted`);
      assert.equal(await stores.alerts.deleteAll(slug, () => false), 13 - first);
    });

    it("a monitor name containing the key separator does not collide", async () => {
      const now = Date.now();
      await stores.alerts.record(slug, alert("1", '","x', H, now));
      assert.deepEqual(await stores.alerts.list(slug, { monitor: "x", limit: 10 }), []);
      assert.equal((await stores.alerts.list(slug, { monitor: '","x', limit: 10 })).length, 1);
    });
  });

  // Each was written to fail before its fix.
  describe("item and expression limits", () => {
    // 64 characters, the longest name a channel can have.
    const channelNames = (n: number) =>
      Array.from({ length: n }, (_, i) => `ch${String(i).padStart(3, "0")}`.padEnd(64, "x"));
    /** Adds channels until the store refuses one (or `attempts` run out); returns the names it accepted. */
    async function fillChannels(attempts: number, secretBytes: number): Promise<string[]> {
      const accepted: string[] = [];
      for (const name of channelNames(attempts)) {
        const r = await stores.teams.addChannel(slug, { name, type: "webhook" }, "c".repeat(secretBytes));
        if (r === "created") accepted.push(name);
      }
      return accepted;
    }
    /** Up to 10 monitors, 16 channels each, together naming every channel in `names`. */
    const monitorsNaming = (names: string[]) =>
      Array.from({ length: Math.min(10, Math.ceil(names.length / 16)) }, (_, i) =>
        M(`m${i}`, { channels: names.slice(i * 16, i * 16 + 16) }),
      );

    it("quota is enforced in the conditional write when the limit drops after the read", async () => {
      await stores.teams.putTeam({ slug, name: "Team", plan: "starter", limit: 1 });
      const r = await stores.teams.applyMonitors(slug, 0, [M("A"), M("B")]);
      assert.deepEqual(r, { ok: false, reason: "quota", limit: 1, count: 2 });
      assert.equal((await stores.teams.getTeam(slug, me))!.revision, 0);
    });

    it("a team at its channel cap with the largest secrets still takes a monitor set at the size cap", async () => {
      await stores.teams.putTeam({ slug, name: "Team", plan: "enterprise", limit: null });
      const accepted = await fillChannels(40, 4096);
      assert.equal(accepted.length + 1, 25, "the channel cap, counting the seeded security channel");
      // Monitors whose JSON is just under the cap, all naming the seeded channel.
      const pad = "x".repeat(2000);
      const set: Monitor[] = [];
      for (let i = 0; JSON.stringify([...set, M(`m${i}`, { expression: pad })]).length < 280 * 1024 - 100; i++) {
        set.push(M(`m${i}`, { expression: pad }));
      }
      const r = await stores.teams.applyMonitors(slug, 0, set);
      assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
    });

    /** A monitor set whose stored JSON is exactly `target` bytes, every monitor naming `channel`. */
    function setOfBytes(target: number, channel: string): Monitor[] {
      const pad = "x".repeat(2000);
      const size = (l: Monitor[]) => Buffer.byteLength(JSON.stringify(l), "utf8");
      const set: Monitor[] = [];
      while (size([...set, M(`m${set.length}`, { expression: pad, channels: [channel] })]) + 2500 < target) {
        set.push(M(`m${set.length}`, { expression: pad, channels: [channel] }));
      }
      let k = 0;
      let last = M(`m${set.length}`, { expression: "", channels: [channel] });
      for (let i = 0; i < 3; i++) {
        k += target - size([...set, last]);
        last = M(`m${set.length}`, { expression: "x".repeat(k), channels: [channel] });
      }
      const out = [...set, last];
      assert.equal(size(out), target);
      return out;
    }

    it("the bounds admit no team item over DynamoDB's limit, with headroom", () => {
      assert.ok(TEAM_ITEM_WORST_CASE_BYTES <= DYNAMODB_ITEM_BYTES - 16 * 1024, String(TEAM_ITEM_WORST_CASE_BYTES));
    });

    it("a 24 KiB team name is refused at provisioning, so the boundary set still applies", async () => {
      // The reviewer's case: before the name was bounded, provisioning took it and apply then
      // failed with DynamoDB's item-size ValidationException.
      await stores.teams.putTeam({ slug, name: "Team", plan: "enterprise", limit: null });
      const refused = await stores.teams
        .putTeam({ slug, name: "n".repeat(24 * 1024), plan: "enterprise", limit: null })
        .then(
          () => false,
          (e) => /name/.test(String(e)),
        );
      await fillChannels(40, MAX_SECRET_CIPHERTEXT_BYTES);
      const r = await stores.teams.applyMonitors(slug, 0, setOfBytes(MAX_MONITOR_SET_BYTES, "security"));
      assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
      assert.ok(refused, "the 24 KiB name was refused");
    });

    it("a worst-case team on every bound applies, and one more byte anywhere is refused", async () => {
      const big = `w-${randomBytes(4).toString("hex")}`.padEnd(MAX_TEAM_SLUG_LENGTH, "x");
      const team = { slug: big, name: "\u00e9".repeat(MAX_TEAM_NAME_BYTES / 2), plan: "p".repeat(MAX_TEAM_PLAN_BYTES) };
      await stores.teams.putTeam({ ...team, limit: MAX_TEAM_LIMIT });
      await stores.teams.addMember(big, me[0]);
      const names = channelNames(MAX_CHANNELS_PER_TEAM);
      for (const name of names) {
        const r = await stores.teams.addChannel(
          big,
          { name, type: "discord" },
          "c".repeat(MAX_SECRET_CIPHERTEXT_BYTES),
        );
        assert.equal(r, "created");
      }
      const r = await stores.teams.applyMonitors(big, 0, setOfBytes(MAX_MONITOR_SET_BYTES, names[0]));
      assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));

      const rejects = async (what: string, p: Promise<unknown>) =>
        assert.equal(
          await p.then(
            () => "accepted",
            () => "refused",
          ),
          "refused",
          what,
        );
      const fresh = `v-${randomBytes(4).toString("hex")}`;
      await rejects("slug", stores.teams.putTeam({ ...team, slug: big + "x", limit: null }));
      await rejects("slug pattern", stores.teams.putTeam({ ...team, slug: "Bad Slug", limit: null }));
      await rejects("name", stores.teams.putTeam({ ...team, slug: fresh, name: team.name + "e", limit: null }));
      await rejects("plan", stores.teams.putTeam({ ...team, slug: fresh, plan: team.plan + "p", limit: null }));
      await rejects("limit", stores.teams.putTeam({ ...team, slug: fresh, limit: MAX_TEAM_LIMIT + 1 }));
      await stores.teams.putTeam({ ...team, slug: fresh, limit: null });
      const name65 = "c".repeat(MAX_CHANNEL_NAME_LENGTH + 1);
      await rejects("channel name", stores.teams.addChannel(fresh, { name: name65, type: "slack" }, "ct"));
      await rejects(
        "channel type",
        stores.teams.addChannel(fresh, { name: "ok", type: "carrier-pigeon" as "slack" }, "ct"),
      );
      await rejects(
        "ciphertext",
        stores.teams.addChannel(fresh, { name: "ok", type: "slack" }, "c".repeat(MAX_SECRET_CIPHERTEXT_BYTES + 1)),
      );
      assert.equal(await stores.teams.addChannel(big, { name: "one-more", type: "slack" }, "ct"), "limit");
      assert.deepEqual(await stores.teams.applyMonitors(big, 1, setOfBytes(MAX_MONITOR_SET_BYTES + 1, names[0])), {
        ok: false,
        reason: "too_large",
      });
    });

    it("concurrent channel adds never pass the cap", async () => {
      await fillChannels(20, 16); // 21 with security
      const results = await Promise.all(
        channelNames(10).map((n) => stores.teams.addChannel(slug, { name: `r${n.slice(1)}`, type: "slack" }, "s")),
      );
      assert.equal(results.filter((r) => r === "created").length, 4);
      assert.equal((await stores.teams.getTeam(slug, me))!.channels.length, 25);
    });

    it("a set naming every channel a team can hold applies within DynamoDB's expression limits", async () => {
      const accepted = await fillChannels(160, 16);
      const r = await stores.teams.applyMonitors(slug, 0, monitorsNaming(accepted));
      assert.equal(r.ok, true, JSON.stringify(r).slice(0, 200));
    });
  });

  describe("the app over HTTP on DynamoDB", () => {
    it("plan, apply, status, alerts and channels work end to end", async () => {
      const cipher = new LocalKeyCipher(randomBytes(32));
      const applyQueue = new MemoryApplyQueue();
      const app = createApp({
        stores,
        verifier: new StaticTokenVerifier([
          { token: "dynamo-token", user: { id: "user_1", email: "dev@example.com" } },
        ]),
        cipher,
        backtester: new UnsupportedBacktester(),
        oauth: { issuer: "i", device_authorization_endpoint: "d", token_endpoint: "t" },
        networks: DEFAULT_NETWORKS,
        planTtlMs: 60_000,
        applyQueue,
        logger: silentLogger,
      });
      const srv = await listen(createHttpServer(app));
      const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
        const res = await fetch(srv.url + path, {
          method,
          headers: { authorization: "Bearer dynamo-token", "content-type": "application/json", ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : undefined };
      };
      try {
        const base = `/v1/teams/${slug}`;
        const ch = await call("POST", `${base}/channels`, {
          name: "ops",
          type: "slack",
          secret: "https://hooks.slack.com/services/T/B/o",
        });
        assert.equal(ch.status, 201);
        const stored = (await stores.teams.channelSecret(slug, "ops"))!;
        assert.ok(!stored.includes("hooks.slack.com"));
        assert.equal(
          await cipher.decrypt(stored, { team: slug, channel: "ops" }),
          "https://hooks.slack.com/services/T/B/o",
        );

        const list = [M("A", { channels: ["ops"] })];
        const p = await call("POST", `${base}/plan`, { base_revision: 0, monitors: list, lookback: "7d" });
        assert.equal(p.status, 200);
        assert.deepEqual(p.body.backtest, [{ name: "A", supported: false, matches: null, samples: [] }]);
        const a = await call(
          "PUT",
          `${base}/monitors`,
          { plan_id: p.body.plan_id, monitors: list, prune: false },
          {
            "if-match": '"0"',
          },
        );
        assert.equal(a.status, 200);
        assert.equal(a.body.revision, 1);
        assert.deepEqual(applyQueue.sent, [
          { schema: "lookout.apply.v1", team: slug, revision: 1, network: list[0].network },
        ]);
        assert.equal((await call("DELETE", `${base}/channels/ops`)).status, 422);

        await stores.alerts.record(slug, alert("x1", "A", H, Date.now()));
        const s = await call("GET", `${base}/status`);
        assert.equal(s.body.monitors[0].alerts_24h, 1);
        assert.deepEqual(
          (await call("GET", `${base}/alerts?since=24h`)).body.alerts.map((x: Alert) => x.id),
          ["x1"],
        );
        const me = await call("GET", "/v1/me");
        assert.ok(me.body.teams.some((t: any) => t.slug === slug && t.monitors.current === 1));
      } finally {
        await srv.close();
      }
    });

    it("a person in no team uses a personal team end to end", async () => {
      const user = `solo_${randomBytes(4).toString("hex")}`;
      const personal = personalSlug(user);
      const app = createApp({
        stores,
        verifier: new ChainVerifier([
          new TeamTokenVerifier(stores.tokens),
          new StaticTokenVerifier([{ token: "solo-token", user: { id: user, email: "solo@example.com" } }]),
        ]),
        cipher: new LocalKeyCipher(randomBytes(32)),
        backtester: new UnsupportedBacktester(),
        oauth: { issuer: "i", device_authorization_endpoint: "d", token_endpoint: "t" },
        networks: DEFAULT_NETWORKS,
        planTtlMs: 60_000,
        applyQueue: new MemoryApplyQueue(),
        logger: silentLogger,
      });
      const srv = await listen(createHttpServer(app));
      const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
        const res = await fetch(srv.url + path, {
          method,
          headers: { authorization: "Bearer solo-token", "content-type": "application/json", ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : undefined };
      };
      try {
        const base = `/v1/teams/${personal}`;
        assert.deepEqual((await call("GET", "/v1/me")).body.teams, [
          { slug: personal, name: "Personal", plan: "personal", monitors: { current: 0, limit: 10 }, role: "owner" },
        ]);
        assert.equal((await call("GET", `${base}/status`)).status, 200);
        assert.equal(await stores.teams.teamExists(personal), false);

        // Two first writes at once: both land on the one team.
        const added = await Promise.all(
          ["ops", "sec"].map((name) =>
            call("POST", `${base}/channels`, {
              name,
              type: "slack",
              secret: `https://hooks.slack.com/services/T/B/${name}`,
            }),
          ),
        );
        assert.deepEqual(
          added.map((r) => r.status),
          [201, 201],
        );
        const list = [M("A", { channels: ["ops"] })];
        const p = await call("POST", `${base}/plan`, { base_revision: 0, monitors: list, lookback: "7d" });
        assert.equal(p.status, 200);
        const a = await call(
          "PUT",
          `${base}/monitors`,
          { plan_id: p.body.plan_id, monitors: list, prune: false },
          { "if-match": '"0"' },
        );
        assert.equal(a.status, 200);
        const issued = await call("POST", `${base}/tokens`, { name: "ci" });
        assert.equal(issued.status, 201);
        assert.equal((await call("DELETE", `${base}/tokens/${issued.body.id}`)).status, 204);
        assert.deepEqual((await call("GET", "/v1/me")).body.teams, [
          { slug: personal, name: "Personal", plan: "personal", monitors: { current: 1, limit: 10 }, role: "owner" },
        ]);
        // The stored item is one the compiler's scan reads like any other team.
        const scanned = await new DynamoTeamRulesSource(documentClient(clientConfig), tables.teams).teamRules();
        assert.ok(scanned.some((t) => t.slug === personal && Array.isArray(t.monitors) && t.monitors.length === 1));
      } finally {
        await srv.close();
      }
    });

    it("an unclaimed team's gap is stored with the feedback TTL; another team's gap has none", async () => {
      const app = createApp({
        stores,
        verifier: new ChainVerifier([
          new TeamTokenVerifier(stores.tokens),
          new StaticTokenVerifier([{ token: "dynamo-token", user: { id: "user_1", email: "dev@example.com" } }]),
        ]),
        cipher: new LocalKeyCipher(randomBytes(32)),
        backtester: new UnsupportedBacktester(),
        oauth: { issuer: "i", device_authorization_endpoint: "d", token_endpoint: "t" },
        networks: DEFAULT_NETWORKS,
        planTtlMs: 60_000,
        applyQueue: new MemoryApplyQueue(),
        logger: silentLogger,
        maxUnclaimedTeams: 1000,
      });
      const srv = await listen(createHttpServer(app));
      const db = documentClient(clientConfig);
      const gap = async (team: string, token: string) => {
        const res = await fetch(`${srv.url}/v1/teams/${team}/feedback`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ type: "gap", message: "Wanted: absence alerts" }),
        });
        assert.equal(res.status, 201);
        const { id, created_at } = (await res.json()) as { id: string; created_at: string };
        const key = { pk: `FEEDBACK#${team}`, sk: `SUBMISSION#${created_at}#${id}` };
        return { item: (await db.send(new GetCommand({ TableName: tables.teams, Key: key }))).Item!, created_at };
      };
      try {
        const signup = (await (await fetch(srv.url + "/v1/signup", { method: "POST" })).json()) as {
          team: { slug: string };
          token: string;
        };
        const unclaimed = await gap(signup.team.slug, signup.token);
        assert.equal(
          unclaimed.item.ttl,
          Math.floor(Date.parse(unclaimed.created_at) / 1000) + FEEDBACK_RETENTION_DAYS * 86_400,
        );
        assert.equal((await gap(slug, "dynamo-token")).item.ttl, undefined);
      } finally {
        await srv.close();
      }
    });

    it("two teams with the same monitor and channel names stay separate", async () => {
      const other = `${slug}-b`;
      await stores.teams.putTeam({ slug: other, name: "Other", plan: "starter", limit: 10 });
      await stores.teams.addMember(other, userPrincipal("user_2"));
      await stores.teams.addChannel(other, { name: "security", type: "slack" }, "ct-other");
      assert.ok((await stores.teams.applyMonitors(other, 0, [M("A")])).ok);
      const app = createApp({
        stores,
        verifier: new StaticTokenVerifier([
          { token: "dynamo-token", user: { id: "user_1", email: "dev@example.com" } },
        ]),
        cipher: new LocalKeyCipher(randomBytes(32)),
        backtester: new UnsupportedBacktester(),
        oauth: { issuer: "i", device_authorization_endpoint: "d", token_endpoint: "t" },
        networks: DEFAULT_NETWORKS,
        planTtlMs: 60_000,
        applyQueue: new MemoryApplyQueue(),
        logger: silentLogger,
      });
      const srv = await listen(createHttpServer(app));
      const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
        const res = await fetch(srv.url + path, {
          method,
          headers: { authorization: "Bearer dynamo-token", "content-type": "application/json", ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await res.text();
        return { status: res.status, body: text ? JSON.parse(text) : undefined };
      };
      try {
        const before = await stores.teams.getTeam(other, [userPrincipal("user_2")]);
        const list = [M("A")];
        const p = await call("POST", `/v1/teams/${slug}/plan`, { base_revision: 0, monitors: list, lookback: "7d" });
        assert.equal(p.status, 200);
        // user_1's plan for their own team does not open the other team.
        const put = await call(
          "PUT",
          `/v1/teams/${other}/monitors`,
          { plan_id: p.body.plan_id, monitors: list, prune: true },
          { "if-match": '"1"' },
        );
        assert.equal(put.status, 404);
        const add = await call("POST", `/v1/teams/${other}/channels`, {
          name: "ops",
          type: "slack",
          secret: "https://hooks.slack.com/services/T/B/x",
        });
        assert.equal(add.status, 404);
        assert.equal((await call("DELETE", `/v1/teams/${other}/channels/security`)).status, 404);
        // The same names on user_1's own team are independent of the other team's.
        const a = await call(
          "PUT",
          `/v1/teams/${slug}/monitors`,
          { plan_id: p.body.plan_id, monitors: list, prune: false },
          { "if-match": '"0"' },
        );
        assert.equal(a.status, 200);
        assert.ok((await stores.teams.applyMonitors(slug, 1, [])).ok);
        assert.equal((await call("DELETE", `/v1/teams/${slug}/channels/security`)).status, 204);
        await stores.alerts.record(other, alert("o1", "A", H, Date.now()));
        const status = await call("GET", `/v1/teams/${slug}/status`);
        assert.deepEqual(status.body.monitors, []);
        assert.deepEqual((await call("GET", `/v1/teams/${slug}/alerts`)).body.alerts, []);
        assert.deepEqual(await stores.teams.getTeam(other, [userPrincipal("user_2")]), before);
      } finally {
        await srv.close();
      }
    });
  });
});
