// SPDX-License-Identifier: MIT OR Apache-2.0
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { DynamoTransitionStore, type DynamoDocumentClient } from "../src/dynamo-transitions.ts";
import { conformance } from "./transition-conformance.ts";
import { approvalConformance } from "../../../examples/portable-client/conformance.ts";
import { inboxConformance } from "../../../examples/portable-inbox/conformance.ts";

// Optional real DynamoDB Local integration. The isolated LocalStack image supplies
// both the DynamoDB Local jar and boto3. Only 127.0.0.1 inside the container is used.
const container = process.env.PREMIER_TEST_DYNAMO_CONTAINER!;
const python = process.env.PREMIER_TEST_DYNAMO_PYTHON ?? "/opt/code/localstack/.venv/bin/python";
const tableName = "premier_" + randomUUID().replaceAll("-", "");

function request(name: string, input: unknown) {
  const data = JSON.stringify(input, (k, v) => v instanceof Uint8Array ? { "$bytes": [...v] } : v);
  const script = `
import json, boto3, botocore
from boto3.dynamodb.types import TypeDeserializer, TypeSerializer
db = boto3.client("dynamodb", endpoint_url="http://127.0.0.1:8000", region_name="us-east-1",
                  aws_access_key_id="local", aws_secret_access_key="local")
def decode(obj):
    if "$bytes" in obj: return bytes(obj["$bytes"])
    for k in ("Key", "Item", "ExpressionAttributeValues", "ExclusiveStartKey"):
        if k in obj: obj[k] = {a:TypeSerializer().serialize(v) for a,v in obj[k].items()}
    return obj
def item(obj):
    return {k:({"$bytes": list(v["B"])} if "B" in v else TypeDeserializer().deserialize(v)) for k,v in obj.items()}
try:
    inp=json.loads(${JSON.stringify(data)}, object_hook=decode)
    res=db.${name}(**inp)
    for k in ("Item","Attributes","LastEvaluatedKey"):
        if k in res: res[k]=item(res[k])
    if "Items" in res: res["Items"]=[item(r) for r in res["Items"]]
    print(json.dumps({k:v for k,v in res.items() if k in ("Item","Items","Attributes","LastEvaluatedKey")},default=int))
except botocore.exceptions.ClientError as e:
    print(json.dumps({"name":e.response["Error"]["Code"],"message":str(e),"CancellationReasons":e.response.get("CancellationReasons")},default=str))
`;
  return new Promise<Record<string, any>>((resolve, reject) => {
    const proc = execFile("docker", ["exec", "-i", container, python, "-"], (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr));
      try {
        const result = JSON.parse(stdout, (k, v) => v?.$bytes ? Uint8Array.from(v.$bytes) : v);
        if (result.name) reject(Object.assign(new Error(result.message), result));
        else resolve(result);
      } catch (e) { reject(e); }
    });
    proc.stdin!.end(script);
  });
}
const client: DynamoDocumentClient = {
  get: i => request("get_item",i),
  update: i => request("update_item",i),
  transactWrite: i => request("transact_write_items",i),
  query: i => request("query",i),
};
const open = async () => new DynamoTransitionStore({client,tableName});
const keys = (partition:string, sort:string) => [{AttributeName:partition,KeyType:"HASH"},{AttributeName:sort,KeyType:"RANGE"}];
const create = (tableName: string) => request("create_table",{
  TableName:tableName, BillingMode:"PAY_PER_REQUEST",
  AttributeDefinitions:["pk","sk","dueShard","alarmAtMs"].map(AttributeName => ({AttributeName,AttributeType:AttributeName==="alarmAtMs"?"N":"S"})),
  KeySchema:keys("pk","sk"), GlobalSecondaryIndexes:[{IndexName:"due",KeySchema:keys("dueShard","alarmAtMs"),Projection:{ProjectionType:"ALL"}}],
});
await create(tableName);
try {
  await conformance(await open(),open);
  console.log("DynamoDB Local passed compact transition conformance");
  const approvals = tableName + "_approvals";
  await create(approvals);
  try {
    await approvalConformance(async () => ({ store: new DynamoTransitionStore({ client, tableName: approvals }) }));
    console.log("DynamoDB Local passed four HTTP bindings with a restarted approval scheduler");
  } finally {
    await request("delete_table", { TableName: approvals });
  }
  const queue = tableName + "_inbox";
  await create(queue);
  try {
    await inboxConformance(await open(), new DynamoTransitionStore({ client, tableName: queue }));
    console.log("DynamoDB Local passed early approvals across two tables");
  } finally {
    await request("delete_table", { TableName: queue });
  }
} finally {
  await request("delete_table",{TableName:tableName});
}
