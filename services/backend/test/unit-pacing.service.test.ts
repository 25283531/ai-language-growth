import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { UnitPacingService } from '../src/curriculum/unit-pacing.service';

const lessonInput = {
  learnerId: 'learner-1',
  unitId: 'unit-1',
  contentVersion: 'v1',
  sentenceIds: ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'],
  wordKeys: ['apple', 'pear'],
  grammarIds: ['g1'],
};

describe('单元周进度自动推进', () => {
  it('新单元第 1 天不锁；完成当天后同一天锁定，次日自动进入第 2 天', async () => {
    const db = new FakeDb();
    const service = new UnitPacingService(db as never);
    const day1 = new Date('2026-11-29T02:00:00.000Z'); // 北京时间 10:00

    const first = await service.resolveForLesson({ ...lessonInput, now: day1 });
    assert.equal(first.meta.dayIndex, 1);
    assert.equal(first.meta.lockedUntilTomorrow, false);
    assert.equal(first.meta.weekCompleted, false);

    await service.completeDay({ ...lessonInput, dayIndex: 1, now: day1 });
    const sameDay = await service.resolveForLesson({ ...lessonInput, now: day1 });
    assert.equal(sameDay.meta.dayIndex, 1);
    assert.equal(sameDay.meta.lockedUntilTomorrow, true);
    assert.equal(sameDay.meta.nextUnlockAt, '2026-11-29T16:00:00.000Z');

    const nextDay = await service.resolveForLesson({
      ...lessonInput,
      now: new Date('2026-11-30T02:00:00.000Z'),
    });
    assert.equal(nextDay.meta.dayIndex, 2);
    assert.equal(nextDay.meta.lockedUntilTomorrow, false);
  });

  it('当天没完成时，隔几天回来仍停在原天，不自动跳课', async () => {
    const db = new FakeDb();
    const service = new UnitPacingService(db as never);
    const day = new Date('2026-11-29T02:00:00.000Z');
    await service.resolveForLesson({ ...lessonInput, now: day });

    const later = await service.resolveForLesson({
      ...lessonInput,
      now: new Date('2026-12-03T02:00:00.000Z'),
    });
    assert.equal(later.meta.dayIndex, 1);
  });

  it('第 5 天完成后本周结束，之后只返回第 5 天复习', async () => {
    const db = new FakeDb();
    const service = new UnitPacingService(db as never);
    const now = new Date('2026-11-29T02:00:00.000Z');
    await service.resolveForLesson({ ...lessonInput, now });
    for (let day = 1; day <= 5; day += 1) {
      await service.completeDay({ ...lessonInput, dayIndex: day, now });
    }
    const afterWeek = await service.resolveForLesson({
      ...lessonInput,
      now: new Date('2026-11-30T02:00:00.000Z'),
    });
    assert.equal(afterWeek.meta.dayIndex, 5);
    assert.equal(afterWeek.meta.weekCompleted, true);
    assert.deepEqual(afterWeek.meta.stages, ['PASSAGE', 'EXPRESSION']);
  });

  it('课文内容改版后从第 1 天重新开始', async () => {
    const db = new FakeDb();
    const service = new UnitPacingService(db as never);
    const now = new Date('2026-11-29T02:00:00.000Z');
    await service.resolveForLesson({ ...lessonInput, now });
    await service.completeDay({ ...lessonInput, dayIndex: 1, now });

    const revised = await service.resolveForLesson({
      ...lessonInput,
      contentVersion: 'v2',
      now: new Date('2026-11-30T02:00:00.000Z'),
    });
    assert.equal(revised.meta.dayIndex, 1);
    assert.equal(revised.contentVersion, 'v2');
  });
});

class FakeDb {
  private progress: Record<string, unknown> | null = null;
  private plans = new Map<string, Record<string, unknown>>();

  readonly curriculum_unit_day_plans = {
    upsert: async (args: {
      where: { unitId_contentVersion_dayIndex: { unitId: string; contentVersion: string; dayIndex: number } };
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    }) => {
      const key = JSON.stringify(args.where.unitId_contentVersion_dayIndex);
      const row = this.plans.get(key);
      const saved = { id: key, ...(row ?? args.create), ...args.update };
      this.plans.set(key, saved);
      return saved;
    },
    findMany: async (args: { where: { unitId: string; contentVersion: string } }) =>
      [...this.plans.values()]
        .filter((row) => row.unitId === args.where.unitId && row.contentVersion === args.where.contentVersion)
        .sort((left, right) => Number(left.dayIndex) - Number(right.dayIndex)),
  };

  readonly learner_unit_progress = {
    findUnique: async (args: { where: { learnerId_unitId: { learnerId: string; unitId: string } } }) => {
      if (!this.progress) return null;
      const where = args.where.learnerId_unitId;
      return this.progress.learnerId === where.learnerId && this.progress.unitId === where.unitId
        ? this.progress
        : null;
    },
    create: async (args: { data: Record<string, unknown> }) => {
      this.progress = {
        id: 'progress-1',
        ...args.data,
        lastCompletedAt: null,
        completedAt: null,
      };
      return this.progress;
    },
    update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      if (!this.progress || this.progress.id !== args.where.id) throw new Error('progress not found');
      this.progress = { ...this.progress, ...args.data };
      return this.progress;
    },
  };
}