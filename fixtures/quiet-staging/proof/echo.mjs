import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

const summarize = (values) => {
  const sorted = values.toSorted((a, b) => a - b);
  const percentile = (p) => sorted[Math.ceil(p * sorted.length) - 1];
  assert.ok(sorted[0] >= 0, 'Expected a common local wall clock');
  return { p50: percentile(0.5), p95: percentile(0.95) };
};

// Fixed synthetic responder for the isolated workerd proof. It has no native
// adapter. Only the exact sample armed by this process can receive a reply.
export const proofEcho = (gateway) => {
  let step;
  let expected;
  let pending;
  let replyAcknowledgment;
  const arrivals = [];
  const replies = [];
  const admitted = new Set();
  const local = {
    async admit({ receipt }) {
      if (!expected || receipt.body !== expected) {
        return {
          localMessageId: null,
          reference: 'synthetic-hold',
          state: 'held',
        };
      }
      step = 'reserve';
      expected = undefined;
      const createdAt = Date.parse(receipt.createdAt);
      arrivals.push(Date.now() - createdAt);
      assert.ok(!admitted.has(receipt.id));
      admitted.add(receipt.id);
      await gateway.reserve(receipt.id, receipt.target);
      const localMessageId = randomUUID();
      step = 'admission';
      pending = { createdAt, id: receipt.id, localMessageId };
      return { localMessageId, reference: 'synthetic-echo', state: 'admitted' };
    },
    async flush() {
      if (!pending) {
        return;
      }
      const { createdAt, id, localMessageId } = pending;
      pending = undefined;
      step = 'claim';
      const claim = await gateway.claimSubmission(id, randomUUID(), false);
      assert.ok(claim.claimed);
      step = 'authorize';
      await gateway.authorize(id);
      step = 'receipt';
      await gateway.recordReceipt(id, {
        localMessageId,
        receiptReference: 'synthetic-echo',
        state: 'accepted',
      });
      step = 'reply';
      replyAcknowledgment = gateway.recordReply(id, {
        body: `echo-${id}`,
        localReplyId: randomUUID(),
        replyToLocalMessageId: localMessageId,
      });
      await replyAcknowledgment;
      replies.push(Date.now() - createdAt);
    },
  };
  const measure = async (client, tool) => {
    const samples = 25;
    const reads = [];
    for (let index = 0; index < samples; index += 1) {
      step = 'delivery';
      replyAcknowledgment = undefined;
      expected = randomUUID();
      const sent = await client.callTool({
        arguments: {
          body: expected,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          operationKey: randomUUID(),
          targetId: 'recipient',
        },
        name: tool('message.send'),
      });
      assert.ok(!sent.isError, 'Synthetic admission denied');
      const { id, createdAt } = sent.structuredContent.receipt;
      const result = await client.callTool({
        arguments: { id, timeoutMs: 3000 },
        name: tool('message.wait'),
      });
      reads.push(Date.now() - Date.parse(createdAt));
      assert.ok(!result.isError, 'Synthetic reply wait denied');
      const { receipt, timedOut } = result.structuredContent;
      assert.equal(
        timedOut,
        false,
        `Local sample ${index + 1} stopped at ${step}`
      );
      assert.equal(receipt.id, id);
      assert.deepEqual(receipt.providerReceipt, { state: 'accepted' });
      assert.deepEqual(receipt.reply, { body: `echo-${id}` });
      // The SDK can read the persisted reply before the station sees its ACK.
      assert.ok(replyAcknowledgment);
      await replyAcknowledgment;
    }
    assert.equal(admitted.size, samples);
    assert.equal(replies.length, samples);
    console.log(
      'Local admission latency (ms)',
      JSON.stringify({
        hostReceived: summarize(arrivals),
        relayReplyAcknowledged: summarize(replies),
        samples,
        sdkReplyObserved: summarize(reads),
      })
    );
  };
  return { local, measure };
};
