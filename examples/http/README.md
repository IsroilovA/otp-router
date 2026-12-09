# HTTP walkthrough

Run the [local server](../../docs/running.md) first. These commands use its fake provider, which accepts sends but does not deliver a usable OTP. Use a private backend connection and keep the Bearer key, codes, and request bodies out of logs. The examples use two recipients so their admission cooldowns do not interfere.

Run this setup in the same shell as the requests:

```sh
BASE=http://127.0.0.1:3000
API_KEY=$(node --env-file=.env -p 'process.env.OTP_ROUTER_API_KEY')
new_key() { node -p 'require("node:crypto").randomUUID()'; }
```

## Provision the project and route

Run the [administration example](../admin/README.md) to create the demo project and backend grant, fake provider account and instance, `login` policy, and their assignments. Creating the project alone is insufficient to send.

```sh
pnpm build
node --env-file=.env examples/admin/run.ts
```

The script uses the separate `OTP_ROUTER_ADMIN_KEY` and stable request keys, so unchanged provisioning requests can be replayed. For the authorized configuration, set `OTP_ROUTER_PROJECT_AUTHORIZATION=required` before provisioning and preserve it on retries. Project mutation and ETag rules are documented in [administration contracts](../../docs/api.md#administration).

## Managed verification

Create a challenge and retain the request key and exact body. The response contains `challengeId`; it does not contain the generated code.

```sh
MANAGED_KEY=$(new_key)
MANAGED_BODY='{"recipient":{"type":"phone","phoneNumber":"+998901234567"},"purpose":"login","contextId":"managed-demo-1","integrationReference":"Flow.Managed:AbC-09","policyId":"login"}'
MANAGED_RESPONSE=$(curl -fsS -X POST "$BASE/v1/projects/demo/challenges" \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $MANAGED_KEY" --data-binary "$MANAGED_BODY")
CHALLENGE_ID=$(node -p 'JSON.parse(process.argv[1]).challengeId' "$MANAGED_RESPONSE")
curl -fsS "$BASE/v1/projects/demo/challenges/$CHALLENGE_ID" -H "Authorization: Bearer $API_KEY"
```

If the create response is lost, retry the same body with `MANAGED_KEY`. A committed replay returns the original response and `Idempotency-Replayed: true`; recover its `challengeId` and read status afterward because that snapshot may be old. Use a fresh key only for a new intended mutation.

```sh
MANAGED_RESPONSE=$(curl -fsS -X POST "$BASE/v1/projects/demo/challenges" \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $MANAGED_KEY" --data-binary "$MANAGED_BODY")
CHALLENGE_ID=$(node -p 'JSON.parse(process.argv[1]).challengeId' "$MANAGED_RESPONSE")
curl -fsS "$BASE/v1/projects/demo/challenges/$CHALLENGE_ID" -H "Authorization: Bearer $API_KEY"
```

A resend queues another attempt with the original code and deadline. Request it when `actions.resend.allowed` is true, or reconsider a denial after a non-null `actions.resend.availableAt` passes; `null` means wait for a change event. A refused request returns the current snapshot in its error. [Action forecasts](../../docs/api.md#status-and-action-forecasts) do not refresh merely as time passes; the server revalidates every command.

```sh
MANAGED_SEND_KEY=$(new_key)
curl -fsS -X POST "$BASE/v1/projects/demo/challenges/$CHALLENGE_ID/deliveries" \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $MANAGED_SEND_KEY" --data-binary '{"action":"resend"}'
```

On a multi-provider route, resend may move to the next provider after failed or uncertain delivery; `actions.resend.target` shows its choice. When manual selection is enabled, use `{"action":"select","choice":{"type":"provider","providerInstanceId":"sms-main"}}` with an instance allowed by that policy. Each choice needs its own request key; check that choice's forecast in `actions.select.choices`. These choices also apply to external operations.

With a real provider and a code received by the authorized user, submit the code as a **string** to preserve leading zeros. The local fake provider cannot supply a real code for this step. A successful result must be consumed once by the calling backend; receiving or delivering a message is not verification.

```sh
printf 'Received code: '
read -rs RECEIVED_CODE
printf '\n'
VERIFY_KEY=$(new_key)
printf '{"code":"%s","purpose":"login","contextId":"managed-demo-1"}' "$RECEIVED_CODE" | \
  curl -fsS -X POST "$BASE/v1/projects/demo/challenges/$CHALLENGE_ID/verify" \
    -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
    -H "Idempotency-Key: $VERIFY_KEY" --data-binary @-
unset RECEIVED_CODE
```

## External code delivery

The upstream backend generates and verifies its own code. Supply a fixed deadline within the configured policy limit, and retain the code as a string. This one-step create attaches the code and queues initial delivery; the fake provider still sends no message.

```sh
EXTERNAL_DEADLINE=$(node -p 'new Date(Date.now() + 300000).toISOString()')
printf 'External code (6–8 digits): '
read -rs EXTERNAL_CODE
printf '\n'
EXTERNAL_KEY=$(new_key)
EXTERNAL_RESPONSE=$(printf '{"recipient":{"type":"phone","phoneNumber":"+998901234568"},"purpose":"login","contextId":"external-demo-1","integrationReference":"Flow.External:AbC-09","policyId":"login","expiresAt":"%s","code":"%s"}' "$EXTERNAL_DEADLINE" "$EXTERNAL_CODE" | \
  curl -fsS -X POST "$BASE/v1/projects/demo/delivery-operations/with-code" \
    -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
    -H "Idempotency-Key: $EXTERNAL_KEY" --data-binary @-)
# Keep the upstream code and this deadline available until an ambiguous create is reconciled.
OPERATION_ID=$(node -p 'JSON.parse(process.argv[1]).operationId' "$EXTERNAL_RESPONSE")
curl -fsS "$BASE/v1/projects/demo/delivery-operations/$OPERATION_ID" -H "Authorization: Bearer $API_KEY"
```

Using the same action-forecast timing rules as above, resend the **same attached code**. Close the operation when its upstream flow ends, even if delivery remains uncertain. Closing cannot recall an in-flight message and does not verify the code.

```sh
EXTERNAL_SEND_KEY=$(new_key)
curl -fsS -X POST "$BASE/v1/projects/demo/delivery-operations/$OPERATION_ID/deliveries" \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $EXTERNAL_SEND_KEY" --data-binary '{"action":"resend"}'
EXTERNAL_CLOSE_KEY=$(new_key)
curl -fsS -X POST "$BASE/v1/projects/demo/delivery-operations/$OPERATION_ID/close" \
  -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
  -H "Idempotency-Key: $EXTERNAL_CLOSE_KEY" --data-binary '{}'
unset EXTERNAL_CODE
```

For other action choices and error shapes, generate the [OpenAPI reference](../../docs/api.md). Keep each mutation's key and exact body for retries after an ambiguous response.

The examples supply opaque integration references; follow the [correlation contract](../../docs/api.md#integration-correlation). A reference is optional and immutable, is disclosed to authorization/event consumers, and does not replace operation identity or the managed verification binding.
