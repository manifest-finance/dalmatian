// The router's state table, as a CreateTable input: dedupe claims, delivery
// records, folds and dead-man state, keyed `pk` + `sk` (state.ts STATE_SK) as the
// deployed deliveries table is (infra/dynamodb.tf), TTL on `expires_at`.
// History lives in the control plane's alerts table (src/store/dynamo-tables.ts).
// The tests create both in DynamoDB Local; the OpenTofu module must match.
import {
  CreateTableCommand,
  UpdateTimeToLiveCommand,
  type CreateTableCommandInput,
  type DynamoDBClient,
} from "@aws-sdk/client-dynamodb";

export function stateTableDefinition(table: string): CreateTableCommandInput {
  return {
    TableName: table,
    BillingMode: "PAY_PER_REQUEST",
    AttributeDefinitions: [
      { AttributeName: "pk", AttributeType: "S" },
      { AttributeName: "sk", AttributeType: "S" },
    ],
    KeySchema: [
      { AttributeName: "pk", KeyType: "HASH" },
      { AttributeName: "sk", KeyType: "RANGE" },
    ],
  };
}

export async function createStateTable(client: DynamoDBClient, table: string): Promise<void> {
  await client.send(new CreateTableCommand(stateTableDefinition(table)));
  await client.send(
    new UpdateTimeToLiveCommand({
      TableName: table,
      TimeToLiveSpecification: { AttributeName: "expires_at", Enabled: true },
    }),
  );
}
