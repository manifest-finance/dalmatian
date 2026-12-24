// Table definitions for the DynamoDB stores, as CreateTable inputs. The tests
// create them in DynamoDB Local; the OpenTofu module that deploys the tables
// must match these (keys, indexes, and TTL on plans.expires_at, teams.ttl and alerts.expires_at).
import {
  CreateTableCommand,
  DescribeTimeToLiveCommand,
  UpdateTimeToLiveCommand,
  type CreateTableCommandInput,
  type DynamoDBClient,
} from "@aws-sdk/client-dynamodb";
import type { DynamoTables } from "./dynamo.js";

export function tableDefinitions(t: DynamoTables): CreateTableCommandInput[] {
  return [
    {
      TableName: t.teams,
      BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: [
        { AttributeName: "pk", AttributeType: "S" },
        { AttributeName: "sk", AttributeType: "S" },
        { AttributeName: "gsi1pk", AttributeType: "S" },
        { AttributeName: "gsi1sk", AttributeType: "S" },
      ],
      KeySchema: [
        { AttributeName: "pk", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: "by-principal",
          KeySchema: [
            { AttributeName: "gsi1pk", KeyType: "HASH" },
            { AttributeName: "gsi1sk", KeyType: "RANGE" },
          ],
          Projection: { ProjectionType: "KEYS_ONLY" },
        },
      ],
    },
    {
      TableName: t.plans,
      BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: [{ AttributeName: "plan_id", AttributeType: "S" }],
      KeySchema: [{ AttributeName: "plan_id", KeyType: "HASH" }],
    },
    {
      TableName: t.alerts,
      BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: [
        { AttributeName: "team", AttributeType: "S" },
        { AttributeName: "sk", AttributeType: "S" },
        { AttributeName: "team_monitor", AttributeType: "S" },
      ],
      KeySchema: [
        { AttributeName: "team", KeyType: "HASH" },
        { AttributeName: "sk", KeyType: "RANGE" },
      ],
      GlobalSecondaryIndexes: [
        {
          IndexName: "by-monitor",
          KeySchema: [
            { AttributeName: "team_monitor", KeyType: "HASH" },
            { AttributeName: "sk", KeyType: "RANGE" },
          ],
          Projection: { ProjectionType: "ALL" },
        },
      ],
    },
  ];
}

/** TTL attribute per table: plans and alerts expire by expires_at, billing attempt rows in teams by ttl. */
export const tableTtl = (t: DynamoTables): [table: string, attribute: string][] => [
  [t.plans, "expires_at"],
  [t.teams, "ttl"],
  [t.alerts, "expires_at"],
];

/** Creates the three tables and enables TTL on each. For tests and local development. */
export async function createTables(client: DynamoDBClient, t: DynamoTables): Promise<void> {
  for (const def of tableDefinitions(t)) await client.send(new CreateTableCommand(def));
  for (const [table, attribute] of tableTtl(t)) {
    await client.send(
      new UpdateTimeToLiveCommand({
        TableName: table,
        TimeToLiveSpecification: { AttributeName: attribute, Enabled: true },
      }),
    );
    await client.send(new DescribeTimeToLiveCommand({ TableName: table }));
  }
}
