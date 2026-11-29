/**
 * 教学接口控制器。
 *
 * 路径与任务书第 7 章「核心教学 API」对齐：
 *   POST /api/v1/lessons/start
 *   POST /api/v1/lessons/{id}/turn    ← 全局核心接口
 *   POST /api/v1/lessons/{id}/finish
 */
import { Body, Controller, Get, Headers, HttpException, Inject, Optional, Param, Post, Query } from '@nestjs/common';
import {
  lessonFinishRequestSchema,
  lessonStartRequestSchema,
  turnRequestSchema,
} from '@alg/shared-contracts';
import { OrchestratorService } from '../orchestrator/orchestrator.service';
import { LearnerModelService } from '../learner-model/learner-model.service';
import { PrismaService } from '../prisma/prisma.service';
import { SpeechQuotaService } from '../usage/speech-quota.service';
import { AuthService, extractBearerToken } from '../auth/auth.service';
import { ParentReportService } from '../reports/parent-report.service';
import { ClozeService } from '../curriculum/cloze.service';
import { ComprehensionService } from '../curriculum/comprehension.service';
import { ExpressionTaskService } from '../curriculum/expression-task.service';

@Controller('api/v1/lessons')
export class LessonsController {
  constructor(
    @Inject(OrchestratorService) private readonly orchestrator: OrchestratorService,
    @Inject(LearnerModelService) private readonly learnerModel: LearnerModelService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(SpeechQuotaService) private readonly quota: SpeechQuotaService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Optional() @Inject(ClozeService) private readonly cloze?: ClozeService,
    @Optional() @Inject(ComprehensionService) private readonly comprehension?: ComprehensionService,
    @Optional() @Inject(ExpressionTaskService) private readonly expression?: ExpressionTaskService,
  ) {}

  @Post('start')
  async start(
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
    @Headers('cookie') cookie?: string,
  ) {
    const parsed = lessonStartRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new HttpException({ message: '请求参数不合法', detail: parsed.error.flatten() }, 400);
    }
    await this.auth.assertLearnerOwnership(extractBearerToken(authorization, cookie), parsed.data.learnerId);
    return this.orchestrator.startLesson(parsed.data);
  }

  @Post(':id/turn')
  async turn(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('x-speech-quota-reservation') reservationHeader?: string,
    @Headers('authorization') authorization?: string,
    @Headers('cookie') cookie?: string,
  ) {
    const parsed = turnRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new HttpException({ message: '请求参数不合法', detail: parsed.error.flatten() }, 400);
    }
    await this.auth.assertLearnerOwnership(extractBearerToken(authorization, cookie), parsed.data.learnerId);
    // 手机端录音只在本请求内以 data URI 传给 ASR/发音评估，服务端不落盘。
    // 兼容旧客户端的 audioRef，但新客户端应优先使用 audioBase64。
    if (parsed.data.response.audioBase64) {
      if (parsed.data.response.audioRef) {
        throw new HttpException('audioRef 与 audioBase64 只能二选一', 400);
      }
      const contentType = parsed.data.response.audioContentType ?? 'audio/mp4';
      parsed.data.response.audioRef = `data:${contentType};base64,${parsed.data.response.audioBase64}`;
      parsed.data.response.audioBase64 = null;
      parsed.data.response.audioContentType = null;
    }
    if (parsed.data.response.audioRef) {
      const reservationId = String(reservationHeader ?? '').trim();
      if (!reservationId) throw new HttpException('语音课堂提交缺少 ASR 额度租约', 400);
      const reservation = await this.quota.assertReservation({
        reservationId,
        learnerId: parsed.data.learnerId,
        serviceKind: 'asr',
      });
      try {
        const result = await this.orchestrator.handleTurn({
          lessonSessionId: id,
          learnerId: parsed.data.learnerId,
          response: parsed.data.response,
          idempotencyKey: parsed.data.idempotencyKey,
        });
        const seconds = Math.min(
          reservation.requestedUnits,
          Math.max(0, (parsed.data.response.audioDurationMs ?? 0) / 1000),
        );
        await this.quota.settle(reservationId, seconds);
        return result;
      } catch (error) {
        await this.quota.release(reservationId).catch(() => undefined);
        throw error;
      }
    }
    try {
      return await this.orchestrator.handleTurn({
        lessonSessionId: id,
        learnerId: parsed.data.learnerId,
        response: parsed.data.response,
        idempotencyKey: parsed.data.idempotencyKey,
      });
    } catch (error) {
      // 外部服务全不可用时保留固定课程与缓存音频，保证课程不中断（D-015）。
      // 必须返回完整可渲染的 TurnResponse：只回一个「降级错误体」没有
      // directive，客户端其实无法继续上课，不算真正的课程不中断。
      return this.orchestrator.offlineFallback({
        lessonSessionId: id,
        learnerId: parsed.data.learnerId,
        reason: (error as Error).message,
      });
    }
  }

  @Post(':id/finish')
  async finish(
    @Param('id') id: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
    @Headers('cookie') cookie?: string,
  ) {
    const parsed = lessonFinishRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new HttpException({ message: '请求参数不合法', detail: parsed.error.flatten() }, 400);
    }
    await this.auth.assertLearnerOwnership(extractBearerToken(authorization, cookie), parsed.data.learnerId);
    const session = await this.prisma.lesson_sessions.findUnique({ where: { id }, select: { learnerId: true } });
    if (!session || session.learnerId !== parsed.data.learnerId) throw new HttpException('无权访问该课堂', 403);
    return this.orchestrator.finishLesson(
      id,
      parsed.data.learnerId,
      parsed.data.skippedLearningItemIds ?? [],
    );
  }

  /** P3：语法点 + 当前批完形（每批 5 题）。 */
  @Get('topics/:topicId/cloze')
  async clozeBatch(
    @Param('topicId') topicId: string,
    @Query('batch') batch?: string,
  ) {
    if (!this.cloze) throw new HttpException('完形服务未启用', 503);
    const index = Math.max(0, Number.parseInt(batch ?? '0', 10) || 0);
    return this.cloze.payload(topicId, index);
  }

  /** P3：批改一批完形；正确率 <80% 时返回下一批索引。 */
  @Post('topics/:topicId/cloze/grade')
  async clozeGrade(
    @Param('topicId') topicId: string,
    @Body() body: unknown,
    @Headers('authorization') authorization?: string,
    @Headers('cookie') cookie?: string,
    @Headers('x-learner-id') learnerIdHeader?: string,
  ) {
    if (!this.cloze) throw new HttpException('完形服务未启用', 503);
    const learnerId = String(learnerIdHeader ?? '').trim();
    if (!learnerId) throw new HttpException('完形批改缺少学习者标识', 400);
    await this.auth.assertLearnerOwnership(extractBearerToken(authorization, cookie), learnerId);
    const input = (body ?? {}) as { batchIndex?: unknown; answers?: unknown };
    const batchIndex = Math.max(0, Number.parseInt(String(input.batchIndex ?? 0), 10) || 0);
    const answers = Array.isArray(input.answers)
      ? input.answers
          .map((entry) => entry as { itemId?: unknown; answer?: unknown })
          .filter((entry) => typeof entry.itemId === 'string' && typeof entry.answer === 'string')
          .map((entry) => ({ itemId: String(entry.itemId), answer: String(entry.answer) }))
      : [];
    if (!answers.length) throw new HttpException('answers 不能为空', 400);
    return this.cloze.grade(topicId, batchIndex, answers, learnerId);
  }

  /** P4-02：当前教材单元的理解题（2–3 题）。 */
  @Get('topics/:topicId/comprehension')
  async comprehensionBatch(@Param('topicId') topicId: string) {
    if (!this.comprehension) throw new HttpException('理解题服务未启用', 503);
    return this.comprehension.payload(topicId);
  }

  /** P4-02：一次批改本单元理解题。 */
  @Post('topics/:topicId/comprehension/grade')
  async comprehensionGrade(@Param('topicId') topicId: string, @Body() body: unknown) {
    if (!this.comprehension) throw new HttpException('理解题服务未启用', 503);
    const input = (body ?? {}) as { answers?: unknown };
    const answers = Array.isArray(input.answers)
      ? input.answers
          .map((entry) => entry as { itemId?: unknown; answer?: unknown })
          .filter((entry) => typeof entry.itemId === 'string' && typeof entry.answer === 'string')
          .map((entry) => ({ itemId: String(entry.itemId), answer: String(entry.answer) }))
      : [];
    if (!answers.length) throw new HttpException('answers 不能为空', 400);
    return this.comprehension.grade(topicId, answers);
  }

  /** P4-03：当前教材单元的角色扮演/复述模板（参考答案在判分前不下发）。 */
  @Get('topics/:topicId/expression')
  async expressionTask(@Param('topicId') topicId: string) {
    if (!this.expression) throw new HttpException('表达任务服务未启用', 503);
    return this.expression.payload(topicId);
  }

  /** P4-03：按必用短语覆盖率判分；本接口只返回判定，不写学习者证据。 */
  @Post('topics/:topicId/expression/grade')
  async expressionGrade(@Param('topicId') topicId: string, @Body() body: unknown) {
    if (!this.expression) throw new HttpException('表达任务服务未启用', 503);
    const input = (body ?? {}) as { answer?: unknown };
    if (typeof input.answer !== 'string' || !input.answer.trim()) {
      throw new HttpException('answer 不能为空', 400);
    }
    return this.expression.grade(topicId, input.answer);
  }

  @Get(':id')
  async detail(
    @Param('id') id: string,
    @Headers('authorization') authorization?: string,
    @Headers('cookie') cookie?: string,
  ) {
    const session = await this.prisma.lesson_sessions.findUnique({
      where: { id },
      include: {
        interactions: { orderBy: { turnIndex: 'asc' } },
      },
    });
    if (!session) throw new HttpException({ message: '课堂不存在' }, 404);
    await this.auth.assertLearnerOwnership(extractBearerToken(authorization, cookie), session.learnerId);
    return session;
  }
}

/**
 * 学习者接口。
 *
 * 与课程接口使用同一套会话鉴权（AuthService + extractBearerToken）：
 * 每个路由都必须先解析会话，再校验该 learner 是否属于当前账号，
 * 列表接口只返回当前账号名下的学习者 —— 儿童档案属于敏感个人信息，
 * 不允许匿名枚举。（本项目既有鉴权模型不变，这里只是补上遗漏的路由。）
 */
@Controller('api/v1/learners')
export class LearnersController {
  constructor(
    @Inject(LearnerModelService) private readonly learnerModel: LearnerModelService,
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(AuthService) private readonly auth: AuthService,
    @Inject(ParentReportService) private readonly reports: ParentReportService,
  ) {}

  /** 统一入口：解析会话 + 校验归属，返回当前账号 user id。 */
  private async authorize(authorization: string | undefined, cookie: string | undefined, learnerId: string) {
    return this.auth.assertLearnerOwnership(extractBearerToken(authorization, cookie), learnerId);
  }

  @Get()
  async list(
    @Headers('authorization') authorization?: string,
    @Headers('cookie') cookie?: string,
  ) {
    // 先解析会话：无 cookie / 会话过期 -> 401，绝不返回任何学习者的存在性。
    const user = await this.auth.resolveSession(extractBearerToken(authorization, cookie));
    return this.prisma.learner_profiles.findMany({
      where: { userId: user.id, guardianId: user.id },
      select: {
        id: true,
        displayName: true,
        ageGroup: true,
        entryLevel: true,
        currentTopic: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    });
  }

  @Get(':id/profile')
  async profile(
    @Param('id') id: string,
    @Headers('authorization') authorization?: string,
    @Headers('cookie') cookie?: string,
  ) {
    await this.authorize(authorization, cookie, id);
    const profile = await this.prisma.learner_profiles.findUnique({
      where: { id },
      include: { preferences: true },
    });
    if (!profile) throw new HttpException({ message: '学习者不存在' }, 404);
    return profile;
  }

  @Get(':id/abilities')
  async abilities(
    @Param('id') id: string,
    @Headers('authorization') authorization?: string,
    @Headers('cookie') cookie?: string,
  ) {
    await this.authorize(authorization, cookie, id);
    const states = await this.learnerModel.abilitySnapshot(id);
    return {
      learnerId: id,
      states,
      // ⚠️ M1 阈值全部未校准，不得对外表述为「已掌握」
      calibrationNotice:
        'M1 阈值来自原型示意值，尚未经真实儿童样本校准；状态仅供内部教学决策参考。',
    };
  }

  @Get(':id/evidence')
  async evidence(
    @Param('id') id: string,
    @Headers('authorization') authorization?: string,
    @Headers('cookie') cookie?: string,
    @Query('skillNodeId') skillNodeId?: string,
  ) {
    await this.authorize(authorization, cookie, id);
    const rows = await this.prisma.learning_evidence.findMany({
      where: { learnerId: id, ...(skillNodeId ? { skillNodeId } : {}) },
      orderBy: { occurredAt: 'desc' },
      take: 100,
    });
    return rows;
  }

  /**
   * 家长周报：只读、按自然周聚合；不返回原始音频、转写、供应商或成本数据。
   * weekStart 固定为 Asia/Shanghai 周一，默认本周，最多回看最近 8 周。
   */
  @Get(':id/reports/weekly')
  async weeklyReport(
    @Param('id') id: string,
    @Headers('authorization') authorization?: string,
    @Headers('cookie') cookie?: string,
    @Query('weekStart') weekStart?: string,
  ) {
    await this.authorize(authorization, cookie, id);
    return this.reports.weekly(id, weekStart);
  }

  @Get(':id/growth')
  async growth(
    @Param('id') id: string,
    @Headers('authorization') authorization?: string,
    @Headers('cookie') cookie?: string,
  ) {
    await this.authorize(authorization, cookie, id);
    const learner = await this.prisma.learner_profiles.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!learner) throw new HttpException({ message: '学习者不存在' }, 404);

    const [snapshots, memories, upcomingReviews] = await Promise.all([
      this.prisma.learner_growth_snapshots.findMany({
        where: { learnerId: id },
        orderBy: { createdAt: 'desc' },
        take: 30,
      }),
      this.prisma.interaction_memories.findMany({
        where: {
          learnerId: id,
          OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        },
        orderBy: [{ importance: 'desc' }, { updatedAt: 'desc' }],
        take: 30,
        select: {
          id: true,
          memoryType: true,
          content: true,
          importance: true,
          source: true,
          createdAt: true,
          updatedAt: true,
        },
      }),
      this.prisma.review_schedules.findMany({
        where: { learnerId: id, completedAt: null },
        orderBy: { dueAt: 'asc' },
        take: 30,
        select: { skillNodeId: true, dueAt: true, intervalDays: true },
      }),
    ]);

    return {
      learnerId: id,
      snapshots,
      memories,
      upcomingReviews,
      calibrationNotice: '内部原型记录；能力阈值未经真实儿童样本校准，不代表已掌握。',
    };
  }
}
