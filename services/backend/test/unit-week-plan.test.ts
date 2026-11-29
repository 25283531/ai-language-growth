import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { curriculumPassageSchema, type CurriculumPassage } from '@alg/shared-contracts';

import {
  applyUnitDayPlan,
  buildUnitWeekPlan,
} from '../src/curriculum/unit-week-plan';
import {
  chinaDayKey,
  nextChinaMidnight,
} from '../src/curriculum/unit-pacing.service';

const sentences = ['s1', 's2', 's3', 's4', 's5', 's6', 's7'];

describe('教材单元一周 5 天计划', () => {
  it('把课文拆成前半篇和后半篇，第 1 天只学词和听整篇', () => {
    const plan = buildUnitWeekPlan({
      sentenceIds: sentences,
      wordKeys: ['apple', 'pear'],
      grammarIds: ['g1'],
    });
    assert.equal(plan.length, 5);
    assert.deepEqual(plan[0].stages, ['WORDS', 'PASSAGE']);
    assert.deepEqual(plan[0].wordKeys, ['apple', 'pear']);
    assert.deepEqual(plan[0].sentenceIds, sentences);
    assert.deepEqual(plan[1].sentenceIds, ['s1', 's2', 's3', 's4']);
    assert.deepEqual(plan[2].sentenceIds, ['s5', 's6', 's7']);
    assert.deepEqual(plan[2].stages, ['SENTENCE', 'GRAMMAR']);
    assert.deepEqual(plan[3].stages, ['COMPREHENSION', 'CLOZE']);
    assert.deepEqual(plan[4].stages, ['PASSAGE', 'EXPRESSION']);
  });

  it('只有一句的单元不会出现空跟读页', () => {
    const plan = buildUnitWeekPlan({
      sentenceIds: ['only'],
      wordKeys: ['hello'],
      grammarIds: ['g1'],
    });
    assert.deepEqual(plan[1].stages, ['PASSAGE', 'SENTENCE']);
    assert.deepEqual(plan[2].stages, ['GRAMMAR']);
    assert.deepEqual(plan[2].sentenceIds, ['only']);
  });

  it('按天裁课文：第 2 天没有重点词，第 3 天才有语法', () => {
    const passage = fakePassage();
    const plan = buildUnitWeekPlan({
      sentenceIds: sentences,
      wordKeys: ['apple'],
      grammarIds: ['g1'],
    });
    const day2 = applyUnitDayPlan(passage, plan[1], meta(2));
    assert.deepEqual(day2.paragraphs.flatMap((item) => item.sentences.map((s) => s.id)), [
      's1', 's2', 's3', 's4',
    ]);
    assert.deepEqual(day2.focusWords, []);
    assert.deepEqual(day2.grammar, []);

    const day3 = applyUnitDayPlan(passage, plan[2], meta(3));
    assert.deepEqual(day3.paragraphs.flatMap((item) => item.sentences.map((s) => s.id)), [
      's5', 's6', 's7',
    ]);
    assert.deepEqual(day3.grammar.map((point) => point.id), ['g1']);
    assert.equal(day3.dayPlan?.dayIndex, 3);
    assert.equal(day3.audioReady, true);
    assert.doesNotThrow(() => curriculumPassageSchema.parse(day3));
  });
});

describe('中国自然日自动推进', () => {
  it('北京时间 23:59:59 仍是当天，次日 00:00 解锁', () => {
    const beforeMidnight = new Date('2026-11-29T15:59:59.000Z');
    const midnight = new Date('2026-11-29T16:00:00.000Z');
    assert.equal(chinaDayKey(midnight), chinaDayKey(beforeMidnight) + 1);
    assert.equal(nextChinaMidnight(beforeMidnight).toISOString(), midnight.toISOString());
  });
});

function meta(dayIndex: number) {
  return {
    dayIndex,
    dayCount: 5,
    title: `第 ${dayIndex} 天`,
    focusZh: '今天的目标',
    stages: ['PASSAGE'] as const,
    lockedUntilTomorrow: false,
    nextUnlockAt: null,
    weekCompleted: false,
    lastCompletedDay: dayIndex - 1,
  };
}

function fakePassage(): CurriculumPassage {
  return {
    unitId: 'u1',
    topicId: 't1',
    contentVersion: 'v1',
    audioReady: true,
    title: 'Unit 1',
    paragraphs: [{
      sentences: sentences.map((id) => ({
        id,
        en: `Sentence ${id}.`,
        zh: '句子',
        audio: { normalRef: `ref-${id}`, normalSpeed: 1, slowSpeed: 0.65 },
      })),
    }],
    focusWords: [{
      word: 'apple',
      phonetic: '',
      pos: '',
      meaningZh: '苹果',
      examples: [],
      forms: [],
      explanation: '',
      syllables: [],
      difficultPhonemes: [],
      reason: '',
      clips: [],
    }],
    grammar: [{
      id: 'g1',
      title: '一般现在时',
      pattern: 'I like ...',
      explanation: '表示习惯',
      commonError: '',
      examples: [],
    }],
  } as CurriculumPassage;
}