import { Inject, Injectable, Logger } from '@nestjs/common';
import type { CurriculumPassage } from '@alg/shared-contracts';
import { PrismaService } from '../prisma/prisma.service';
import {
  applyUnitDayPlan,
  buildUnitWeekPlan,
  CURRICULUM_DAY_STAGES,
  CURRICULUM_WEEK_DAY_COUNT,
  type CurriculumDayStage,
  type UnitDayPlanMeta,
  type UnitWeekPlanDay,
} from './unit-week-plan';

const CHINA_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface DayPlanRow {
  dayIndex: number;
  title: string;
  focusZh: string;
  stageSequence: string[];
  wordKeys: string[];
  sentenceIds: string[];
  grammarIds: string[];
}

export interface ResolvedUnitDay {
  plan: UnitWeekPlanDay;
  meta: UnitDayPlanMeta;
  contentVersion: string;
  unitId: string;
}

/**
 * 教材单元周节奏：数据库是权威，服务端按自然日自动推进。
 *
 * 规则：
 *  - 新单元从第 1 天开始；
 *  - 当天课堂未结课，重复开课仍是同一天；
 *  - 当天已结课，下一次开课仍是同一天复习，直到 Asia/Shanghai 次日 00:00；
 *  - 跨到次日自动进入下一天，不需要家长/老师操作；
 *  - 第 5 天完成即本周完成，之后只做第 5 天复习，不再新增天数。
 */
@Injectable()
export class UnitPacingService {
  private readonly logger = new Logger(UnitPacingService.name);

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  async resolveForLesson(input: {
    learnerId: string;
    unitId: string;
    contentVersion: string;
    sentenceIds: string[];
    wordKeys: string[];
    grammarIds: string[];
    now?: Date;
  }): Promise<ResolvedUnitDay> {
    const now = input.now ?? new Date();
    const plans = await this.ensureWeekPlan(input);
    const byDay = new Map(plans.map((plan) => [plan.dayIndex, plan]));

    let progress = await this.prisma.learner_unit_progress.findUnique({
      where: { learnerId_unitId: { learnerId: input.learnerId, unitId: input.unitId } },
    });
    if (!progress) {
      progress = await this.prisma.learner_unit_progress.create({
        data: {
          learnerId: input.learnerId,
          unitId: input.unitId,
          contentVersion: input.contentVersion,
          currentDay: 1,
          lastCompletedDay: 0,
          status: 'active',
        },
      });
    } else if (progress.contentVersion !== input.contentVersion) {
      // 教材内容改版后旧进度不能套在新课文上；从第 1 天重新开始，历史课堂仍留在
      // lesson_sessions 里可追溯。
      progress = await this.prisma.learner_unit_progress.update({
        where: { id: progress.id },
        data: {
          contentVersion: input.contentVersion,
          currentDay: 1,
          lastCompletedDay: 0,
          status: 'active',
          lastCompletedAt: null,
          completedAt: null,
        },
      });
    }

    let currentDay = clampDay(progress.currentDay);
    const lastCompletedDay = progress.lastCompletedDay;
    const completedCurrentDay = lastCompletedDay >= currentDay;
    const sameCalendarDay = progress.lastCompletedAt
      ? chinaDayKey(progress.lastCompletedAt) === chinaDayKey(now)
      : false;

    if (completedCurrentDay && !sameCalendarDay) {
      // 昨天（或更早）已经完成当天内容：自动进入下一天。
      currentDay = Math.min(currentDay + 1, CURRICULUM_WEEK_DAY_COUNT);
      progress = await this.prisma.learner_unit_progress.update({
        where: { id: progress.id },
        data: { currentDay },
      });
    }

    const weekCompleted = progress.status === 'completed';
    const lockedUntilTomorrow = !weekCompleted && lastCompletedDay >= currentDay;
    const plan = byDay.get(currentDay) ?? plans[plans.length - 1];
    if (!plan) throw new Error(`单元 ${input.unitId} 没有可用的周计划`);

    const meta: UnitDayPlanMeta = {
      dayIndex: currentDay,
      dayCount: plans.length,
      title: weekCompleted ? '本周复习' : plan.title,
      focusZh: weekCompleted
        ? '本周 5 天已经学完，今天把喜欢的课文和句子再读一遍。'
        : plan.focusZh,
      stages: weekCompleted
        ? ['PASSAGE', 'EXPRESSION']
        : plan.stages,
      lockedUntilTomorrow,
      nextUnlockAt: lockedUntilTomorrow ? nextChinaMidnight(now).toISOString() : null,
      weekCompleted,
      lastCompletedDay,
    };

    return {
      plan: weekCompleted
        ? { ...plan, stages: ['PASSAGE', 'EXPRESSION'] }
        : plan,
      meta,
      contentVersion: input.contentVersion,
      unitId: input.unitId,
    };
  }

  /** 把这天的计划套到已经装配好的完整课文上。 */
  applyDayPlan(passage: CurriculumPassage, resolved: ResolvedUnitDay): CurriculumPassage {
    return applyUnitDayPlan(passage, resolved.plan, resolved.meta);
  }

  /**
   * 结课写回进度。按最大天数记，重复结课不会把进度倒退。
   * 第 5 天完成即本周完成；未完成时不调用，所以不会自动跳天。
   */
  async completeDay(input: {
    learnerId: string;
    unitId: string;
    contentVersion: string;
    dayIndex: number;
    now?: Date;
  }): Promise<void> {
    const now = input.now ?? new Date();
    const dayIndex = clampDay(input.dayIndex);
    const existing = await this.prisma.learner_unit_progress.findUnique({
      where: { learnerId_unitId: { learnerId: input.learnerId, unitId: input.unitId } },
    });
    if (!existing) {
      await this.prisma.learner_unit_progress.create({
        data: {
          learnerId: input.learnerId,
          unitId: input.unitId,
          contentVersion: input.contentVersion,
          currentDay: dayIndex,
          lastCompletedDay: dayIndex,
          status: dayIndex >= CURRICULUM_WEEK_DAY_COUNT ? 'completed' : 'active',
          lastCompletedAt: now,
          completedAt: dayIndex >= CURRICULUM_WEEK_DAY_COUNT ? now : null,
        },
      });
      return;
    }

    const lastCompletedDay = Math.max(existing.lastCompletedDay, dayIndex);
    const weekCompleted = lastCompletedDay >= CURRICULUM_WEEK_DAY_COUNT;
    await this.prisma.learner_unit_progress.update({
      where: { id: existing.id },
      data: {
        contentVersion: input.contentVersion,
        currentDay: Math.max(existing.currentDay, dayIndex),
        lastCompletedDay,
        status: weekCompleted ? 'completed' : 'active',
        lastCompletedAt: now,
        completedAt: weekCompleted ? existing.completedAt ?? now : null,
      },
    });
  }

  private async ensureWeekPlan(input: {
    unitId: string;
    contentVersion: string;
    sentenceIds: string[];
    wordKeys: string[];
    grammarIds: string[];
  }): Promise<UnitWeekPlanDay[]> {
    const generated = buildUnitWeekPlan(input);
    for (const plan of generated) {
      await this.prisma.curriculum_unit_day_plans.upsert({
        where: {
          unitId_contentVersion_dayIndex: {
            unitId: input.unitId,
            contentVersion: input.contentVersion,
            dayIndex: plan.dayIndex,
          },
        },
        update: {
          title: plan.title,
          focusZh: plan.focusZh,
          stageSequence: plan.stages,
          wordKeys: plan.wordKeys,
          sentenceIds: plan.sentenceIds,
          grammarIds: plan.grammarIds,
        },
        create: {
          unitId: input.unitId,
          contentVersion: input.contentVersion,
          dayIndex: plan.dayIndex,
          title: plan.title,
          focusZh: plan.focusZh,
          stageSequence: plan.stages,
          wordKeys: plan.wordKeys,
          sentenceIds: plan.sentenceIds,
          grammarIds: plan.grammarIds,
        },
      });
    }

    const rows = await this.prisma.curriculum_unit_day_plans.findMany({
      where: { unitId: input.unitId, contentVersion: input.contentVersion },
      orderBy: { dayIndex: 'asc' },
    });
    const stored = rows
      .filter((row) => row.dayIndex >= 1 && row.dayIndex <= CURRICULUM_WEEK_DAY_COUNT)
      .map((row) => fromRow(row as DayPlanRow));
    if (stored.length !== CURRICULUM_WEEK_DAY_COUNT) {
      this.logger.warn(
        `单元 ${input.unitId} 周计划行数异常：期望 ${CURRICULUM_WEEK_DAY_COUNT}，实际 ${stored.length}`,
      );
    }
    return stored.length > 0 ? stored : generated;
  }
}

export function chinaDayKey(date: Date): number {
  return Math.floor((date.getTime() + CHINA_OFFSET_MS) / DAY_MS);
}

export function nextChinaMidnight(date: Date): Date {
  return new Date((chinaDayKey(date) + 1) * DAY_MS - CHINA_OFFSET_MS);
}

function clampDay(day: number): number {
  if (!Number.isFinite(day)) return 1;
  return Math.min(Math.max(Math.trunc(day), 1), CURRICULUM_WEEK_DAY_COUNT);
}

function fromRow(row: DayPlanRow): UnitWeekPlanDay {
  const stages = row.stageSequence.filter(isStage);
  return {
    dayIndex: row.dayIndex,
    title: row.title,
    focusZh: row.focusZh,
    // 历史脏行不能把课堂变成空白页：至少保留“读课文”这一段。
    stages: stages.length > 0 ? stages : ['PASSAGE'],
    wordKeys: row.wordKeys ?? [],
    sentenceIds: row.sentenceIds ?? [],
    grammarIds: row.grammarIds ?? [],
  };
}

function isStage(value: string): value is CurriculumDayStage {
  return (CURRICULUM_DAY_STAGES as readonly string[]).includes(value);
}