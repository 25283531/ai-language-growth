import { Inject, Injectable, Logger } from '@nestjs/common';
import { ModelRouterImpl } from '@alg/model-router';
import { AiGatewayService } from '../ai-gateway/ai-gateway.service';
import { PrismaService } from '../prisma/prisma.service';

/**
 * 发音评测模型预热。
 *
 * 背景（2026-11-29 实测）：魔搭 Voice Studio 的 /assess 冷启动 32.65 秒，
 * 同实例下一次请求 1.755 秒。App 冷启动会请求 /user/dashboard，开课会请求
 * /lessons/start，这两个信号都比第一句跟读早，适合用来异步唤醒模型。
 *
 * 边界：
 *  - 只使用 curriculum_audio_clips 里的公开课程音频，绝不读取 uploads/ 下
 *    的儿童录音；
 *  - 预热不是学习调用，不写 learning_evidence，也不写用户 usage ledger；
 *  - 进程内节流 5 分钟，并在预热进行中合并重复触发；
 *  - 不阻塞 dashboard / lessons/start 响应，失败只记日志。
 */
export const PRONUNCIATION_WARMUP_COOLDOWN_MS = 5 * 60_000;

@Injectable()
export class PronunciationWarmupService {
  private readonly logger = new Logger(PronunciationWarmupService.name);
  private lastStartedAt = 0;
  private inFlight: Promise<void> | null = null;

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(ModelRouterImpl) private readonly router: ModelRouterImpl,
    @Inject(AiGatewayService) private readonly gateway: AiGatewayService,
  ) {}

  /**
   * 登记一次预热。调用方不 await；已在预热或仍在冷却期时直接返回。
   * 返回 Promise 仅用于测试与运维手动等待，业务路由不要 await。
   */
  trigger(reason: string): Promise<void> | null {
    if (this.inFlight) return this.inFlight;
    const now = Date.now();
    if (now - this.lastStartedAt < PRONUNCIATION_WARMUP_COOLDOWN_MS) return null;
    this.lastStartedAt = now;
    this.inFlight = this.warm(reason)
      .catch((error: unknown) => {
        this.logger.warn(
          `发音评测预热失败（${reason}）：${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  private async warm(reason: string): Promise<void> {
    // 只取已就绪的公开课程句子；不碰 uploads/ 的儿童录音。
    // 生产数据里 durationMs 可能全部为空，不能用它做过滤或排序；
    // 取最近生成的一批，再从中挑文本最短的句子，避免选到长段落。
    const clips = await this.prisma.curriculum_audio_clips.findMany({
      where: {
        kind: 'sentence',
        status: 'ready',
        speedTier: 'normal',
        audioRef: { not: null },
        text: { not: '' },
      },
      select: { text: true, audioRef: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });
    const clip = clips
      .filter((candidate) => candidate.audioRef)
      .sort((left, right) => left.text.length - right.text.length)[0];
    if (!clip?.audioRef) {
      this.logger.warn('发音评测预热跳过：没有可用的公开课程句子');
      return;
    }

    const decision = await this.router.route({
      serviceKind: 'pronunciation',
      taskRoute: 'pronunciation.phoneme',
    });
    // 预算熔断或 Mock 模式不调用付费供应商。
    if (decision.level === 'L0' || decision.providerAlias.startsWith('mock_')) {
      this.logger.log(`发音评测预热跳过：Router 选择 ${decision.level}/${decision.providerAlias}`);
      return;
    }

    const result = await this.gateway.warmPronunciation(
      {
        audioRef: clip.audioRef,
        targetText: clip.text,
        granularity: 'phoneme',
        timeoutMs: 120000,
      },
      decision,
    );
    if (result.warmed) {
      this.logger.log(
        `发音评测预热完成（${reason}）：${result.providerAlias ?? 'unknown'} ${result.latencyMs ?? 0}ms`,
      );
    }
  }
}
