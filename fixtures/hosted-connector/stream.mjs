const validInvocation = (input) =>
  typeof input?.id === 'string' &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    input?.id
  ) &&
  typeof input?.payload === 'string' &&
  input.payload.length <= 4096;

// Durable Object transport proof. The outer gateway authenticates both roles before dispatch.
export class StreamMailbox {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.waiters = new Map();
  }
  host() {
    return this.env.PROBE_HOST_ID ?? 'probe';
  }
  async fetch(request) {
    const url = new URL(request.url);
    const path = `/hosts/${this.host()}`;
    if (request.method === 'GET' && url.pathname === `${path}/connect`) {
      if (request.headers.get('upgrade') !== 'websocket') {
        return new Response(null, { status: 426 });
      }
      const pair = new WebSocketPair();
      const generation = await this.ctx.storage.transaction(async (storage) => {
        const value = ((await storage.get('generation')) ?? 0) + 1;
        await storage.put('generation', value);
        return value;
      });
      for (const old of this.ctx.getWebSockets()) {
        old.close(1008, 'Superseded');
      }
      this.ctx.acceptWebSocket(pair[1]);
      pair[1].serializeAttachment({ generation, host: this.host() });
      return new Response(null, { status: 101, webSocket: pair[0] });
    }
    if (request.method === 'POST' && url.pathname === `${path}/stream`) {
      const body = await request.text();
      if (body.length > 32_768) {
        return Response.json({ error: 'Too large' }, { status: 413 });
      }
      let input;
      try {
        input = JSON.parse(body) ?? {};
      } catch {
        return new Response(null, { status: 400 });
      }
      if (!validInvocation(input)) {
        return new Response(null, { status: 400 });
      }
      const admitted = await this.ctx.storage.transaction(async (storage) => {
        const prior = await storage.get(`id:${input.id}`);
        if (prior) {
          const existing = await storage.get(`frame:${prior}`);
          return existing.payload === input.payload ? existing : null;
        }
        const sequence = ((await storage.get('sequence')) ?? 0) + 1;
        const frame = { id: input.id, payload: input.payload, sequence };
        await storage.put({
          sequence,
          [`id:${input.id}`]: sequence,
          [`frame:${sequence}`]: frame,
        });
        return frame;
      });
      if (!admitted) {
        return Response.json({ error: 'Conflict' }, { status: 409 });
      }
      if (url.searchParams.get('fault') === 'receipt') {
        await this.ctx.storage.put(`drop:${admitted.sequence}`, true);
      }
      if (url.searchParams.get('fault') === 'commit') {
        for (const socket of this.ctx.getWebSockets()) {
          socket.close(1012, 'Commit fault');
        }
      }
      // Push only after the admission transaction commits. Resume uses this same ordered pump.
      if (url.searchParams.get('fault') !== 'commit') {
        for (const socket of this.ctx.getWebSockets()) {
          await this.pump(socket);
        }
      }
      const timeout = Math.min(
        1000,
        Math.max(0, Number(url.searchParams.get('wait') ?? 0))
      );
      const receipt = await this.wait(admitted.sequence, timeout);
      return Response.json({
        id: input.id,
        receipt: receipt ?? null,
        sequence: admitted.sequence,
      });
    }
    return new Response(null, { status: 404 });
  }
  async wait(sequence, timeout) {
    const { promise, resolve } = Promise.withResolvers();
    const key = Symbol('waiter');
    this.waiters.set(key, { resolve, sequence });
    try {
      const result = await this.ctx.storage.get(`receipt:${sequence}`);
      if (result || !timeout) {
        return result;
      }
      const timer = setTimeout(() => resolve(null), timeout);
      try {
        return await promise;
      } finally {
        clearTimeout(timer);
      }
    } finally {
      this.waiters.delete(key);
    }
  }
  async pump(socket) {
    const attachment = socket.deserializeAttachment();
    if (
      !attachment?.incarnation ||
      attachment.generation !== (await this.ctx.storage.get('generation'))
    ) {
      return;
    }
    const cursor = (await this.ctx.storage.get('ack')) ?? 0;
    const frame = await this.ctx.storage.get(`frame:${cursor + 1}`);
    if (frame && socket.readyState === 1) {
      socket.send(
        JSON.stringify({
          ...frame,
          generation: attachment.generation,
          host: this.host(),
          type: 'invocation',
          version: 1,
        })
      );
    }
  }
  async webSocketMessage(socket, message) {
    try {
      if (typeof message !== 'string' || message.length > 32_768) {
        throw new Error('Invalid frame');
      }
      const frame = JSON.parse(message);
      const attachment = socket.deserializeAttachment();
      if (
        attachment.generation !== (await this.ctx.storage.get('generation')) ||
        frame.version !== 1 ||
        frame.host !== this.host()
      ) {
        throw new Error('Stale frame');
      }
      if (frame.type === 'resume' && !attachment.incarnation) {
        if (
          !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
            frame.incarnation
          ) ||
          !Number.isSafeInteger(frame.cursor) ||
          frame.cursor < 0
        ) {
          throw new Error('Invalid resume');
        }
        await this.ctx.storage.transaction(async (storage) => {
          if (attachment.generation !== (await storage.get('generation'))) {
            throw new Error('Stale connection');
          }
          const currentIncarnation = await storage.get('incarnation');
          if (currentIncarnation && currentIncarnation !== frame.incarnation) {
            throw new Error('Host incarnation changed');
          }
          await storage.put('incarnation', frame.incarnation);
        });
        socket.serializeAttachment({
          ...attachment,
          incarnation: frame.incarnation,
        });
        socket.send(
          JSON.stringify({
            generation: attachment.generation,
            host: this.host(),
            type: 'welcome',
            version: 1,
          })
        );
        await this.pump(socket);
        return;
      }
      if (
        frame.type !== 'receipt' ||
        !Number.isSafeInteger(frame.hostCommittedAt) ||
        frame.generation !== attachment.generation ||
        frame.incarnation !== attachment.incarnation
      ) {
        throw new Error('Invalid receipt');
      }
      if (await this.ctx.storage.get(`drop:${frame.sequence}`)) {
        await this.ctx.storage.delete(`drop:${frame.sequence}`);
        socket.close(1012, 'Receipt fault');
        return;
      }
      await this.commitReceipt(socket, frame);
    } catch {
      socket.close(1008, 'Invalid stream frame');
    }
  }
  async commitReceipt(socket, frame) {
    await this.ctx.storage.transaction(async (storage) => {
      if (frame.generation !== (await storage.get('generation'))) {
        throw new Error('Stale connection');
      }
      const ack = (await storage.get('ack')) ?? 0;
      const expected = await storage.get(`frame:${frame.sequence}`);
      if (
        !expected ||
        expected.id !== frame.id ||
        expected.payload !== frame.result ||
        frame.sequence > ack + 1
      ) {
        throw new Error('Invalid receipt');
      }
      const existing = await storage.get(`receipt:${frame.sequence}`);
      if (
        existing &&
        (existing.id !== frame.id || existing.result !== frame.result)
      ) {
        throw new Error('Conflicting receipt');
      }
      await storage.put({
        ack: Math.max(ack, frame.sequence),
        [`receipt:${frame.sequence}`]: {
          hostCommittedAt: frame.hostCommittedAt,
          id: frame.id,
          result: frame.result,
          sequence: frame.sequence,
        },
      });
    });
    for (const waiter of this.waiters.values()) {
      if (waiter.sequence === frame.sequence) {
        waiter.resolve({
          hostCommittedAt: frame.hostCommittedAt,
          id: frame.id,
          result: frame.result,
          sequence: frame.sequence,
        });
      }
    }
    await this.pump(socket);
  }
}
