import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Exercise the twin's review API separately from the App-identity and Feishu permission checks.
// A fixture user is deliberately used here. The Worker integration tests verify the installation token.
export async function roundTripReview(github, target, control) {
  const path = "/pulls/" + target.number + "/reviews";
  const elsewhere = "/pulls/" + control.number + "/reviews";
  const untouched = await github(elsewhere);
  const before = await github(path);
  const marker = "aoa-review-contract-" + randomUUID();
  const body = "Reviewed " + target.head.sha + "\n\n<!-- " + marker + " -->";
  const sent = await github(path, { method: "POST", status: [200, 201], body: { event: "COMMENT", commit_id: target.head.sha, body } });
  assert.ok(Number.isSafeInteger(sent.id) && sent.id > 0);
  const reviewed = await github(path + "/" + sent.id);
  assert.equal(reviewed.id, sent.id);
  assert.equal(reviewed.commit_id, target.head.sha);
  assert.equal(reviewed.state.toUpperCase(), "COMMENTED");
  assert.equal(reviewed.body, body);
  const after = await github(path);
  assert.equal(after.length, before.length + 1);
  assert.deepEqual(after.filter((r) => r.body?.includes(marker)).map((r) => r.id), [sent.id]);
  assert.deepEqual(await github(elsewhere), untouched);
  return reviewed.id;
}
