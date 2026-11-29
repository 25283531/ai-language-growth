import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PronunciationWarmupService } from '../src/speech/pronunciation-warmup.service.ts';

const clip = {
  text: 'Look!',
  audioRef: '/api/v1/media/audio/9ba79dfa2623de31cb735147.mp3',
};

const decision = {
  level: 'L1',
  serviceKind: 'pronunciation',
  providerAlias: 'configured_pronunciation_modelscope',
  modelAlias: 'modelscope-voice-studio',
  maxRetries: 0,
  timeoutMs: 120000,
  fallbackAliases: [],
} as never;

function makeService(options: {
  clip?: typeof clip | null;
  decision?: unknown;
  warmError?: Error;
} = {}) {
  const calls: Array<{ request: Record<string, unknown>; decision: unknown }> = [];
  const prisma = {
    curriculum_audio_clips: {
      findMany: async () => {
        if (options.clip === undefined) return [clip];
        return options.clip ? [options.clip] : [];
      },
    },
  };
  const router = {
    route: async () => options.decision ?? decision,
  };
  const gateway = {
    warmPronunciation: async (request: Record<string, unknown>, routed: unknown) => {
      calls.push({ request, decision: routed });
      if (options.warmError) throw options.warmError;
      return { warmed: true, providerAlias: 'modelscope-voice-studio', latencyMs: 1755 };
    },
  };
  return {
    service: new PronunciationWarmupService(prisma as never, router as never, gateway as never),
    calls,
  };
}

describe('发音评测预热', () => {
  it('只用公开课程句子异步预热，不传儿童录音', async () => {
    const { service, calls } = makeService();
    await service.trigger('app_launch');

    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].request, {
      audioRef: clip.audioRef,
      targetText: clip.text,
      granularity: 'phoneme',
      timeoutMs: 120000,
    });
  });

  it('预热进行中合并重复触发，完成后 5 分钟内不再调用供应商', async () => {
    const { service, calls } = makeService();
    const first = service.trigger('app_launch');
    const second = service.trigger('lesson_start');
    assert.equal(second, first);
    await first;
    await second;

    assert.equal(calls.length, 1);
    assert.equal(service.trigger('lesson_start'), null);
    assert.equal(calls.length, 1);
  });

  it('没有公开课程音频时静默跳过', async () => {
    const { service, calls } = makeService({ clip: null });
    await service.trigger('app_launch');
    assert.equal(calls.length, 0);
  });

  it('预算熔断或 Mock 模式不调用供应商', async () => {
    const { service, calls } = makeService({
      decision: { ...decision, level: 'L0', providerAlias: 'mock_pronunciation' },
    });
    await service.trigger('app_launch');
    assert.equal(calls.length, 0);
  });

  it('预热失败不向请求链路抛错', async () => {
    const { service, calls } = makeService({ warmError: new Error('provider cold start failed') });
    await service.trigger('app_launch');
    assert.equal(calls.length, 1);
  });
});
