import type { ModelProvider, ModelRequest, ModelResponse } from '@future-agi/omega-core';

export class BudgetExhaustedError extends Error {
  limit: number;
  constructor(limit: number) {
    super(`model call budget of ${limit} reached`);
    this.limit = limit;
  }
}

export class GateInterruptedError extends Error {
  constructor() {
    super('model call interrupted before its turn');
  }
}

export interface GateOptions {
  provider: ModelProvider;
  minIntervalMs: number;
  maxCalls: number;
  calls: number;
  lastCallAt: number;
  now: () => number;
  wait: (ms: number) => Promise<void>;
  onCall: (usage: { calls: number; lastCallAt: number }) => Promise<void>;
}

export class ModelGate {
  calls: number;
  lastCallAt: number;
  private readonly options: GateOptions;

  constructor(options: GateOptions) {
    this.options = options;
    this.calls = options.calls;
    this.lastCallAt = options.lastCallAt;
  }

  get exhausted(): boolean {
    return this.calls >= this.options.maxCalls;
  }

  provider(): ModelProvider {
    const inner = this.options.provider;
    return Object.create(inner, {
      generate: { value: (request: ModelRequest): Promise<ModelResponse> => this.generate(request) },
      stream: { value: undefined },
    }) as ModelProvider;
  }

  private async generate(request: ModelRequest): Promise<ModelResponse> {
    if (this.exhausted) throw new BudgetExhaustedError(this.options.maxCalls);
    const ready = this.lastCallAt + this.options.minIntervalMs;
    const delay = ready - this.options.now();
    if (delay > 0) {
      await this.options.wait(delay);
      if (this.options.now() < ready) throw new GateInterruptedError();
    }
    this.calls++;
    this.lastCallAt = this.options.now();
    await this.options.onCall({ calls: this.calls, lastCallAt: this.lastCallAt });
    return this.options.provider.generate(request);
  }
}
