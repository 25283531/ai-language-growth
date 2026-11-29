import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  calibrateModelscopeScore,
  combineModelscopeTeachingScore,
  scoreSingleWordAudio,
} from '@alg/ai-provider-sdk';

/**
 * openpronounce 分数标定：中文母语者 40 分按母语水平标为 95；
 * 40 分以下压降（一般 62、含糊 34），只有原始满分才显示 100。
 */
describe('modelscope 评测分标定', () => {
  it('40 分是母语者水平，标定为 95', () => {
    assert.equal(calibrateModelscopeScore(40), 95);
  });

  it('40 分以下压降，读得一般不会拿到高分', () => {
    assert.equal(calibrateModelscopeScore(0), 0);
    assert.equal(calibrateModelscopeScore(10), 12);
    assert.equal(calibrateModelscopeScore(20), 34);
    assert.equal(calibrateModelscopeScore(30), 62);
  });

  it('40 分以上平缓上升，满分只给原始满分', () => {
    assert.equal(calibrateModelscopeScore(50), 96);
    assert.equal(calibrateModelscopeScore(100), 100);
    assert.notEqual(calibrateModelscopeScore(60), 100);
  });

  it('越界与非法输入不越界', () => {
    assert.equal(calibrateModelscopeScore(-5), 0);
    assert.equal(calibrateModelscopeScore(Number.NaN), 0);
  });
});

/** 单个单词没有「读错一个词」的中间态，改为综合音素距离与音素错误率。 */
describe('modelscope 单词评测分', () => {
  it('读对给 100，差一个音仍能过 50 分门禁', () => {
    assert.equal(scoreSingleWordAudio(0, null, 'mother'), 100);
    assert.equal(scoreSingleWordAudio(1, null, 'mother'), 80);
    assert.equal(scoreSingleWordAudio(2, null, 'mother'), 60);
    assert.equal(scoreSingleWordAudio(3, null, 'mother'), 40);
  });

  it('距离大就是读错，不再给 30 分保底', () => {
    assert.equal(scoreSingleWordAudio(5, null, 'mother'), 0);
    assert.equal(scoreSingleWordAudio(9, null, 'mother'), 0);
  });

  it('音素错误率更低时取较高分，避免距离波动导致 0/100', () => {
    assert.equal(scoreSingleWordAudio(3, 0.4, 'mother'), 60);
    assert.equal(scoreSingleWordAudio(4, 0.2, 'mother'), 80);
  });

  it('完全没听到声音才是 0 分', () => {
    assert.equal(scoreSingleWordAudio(1, null, ''), 0);
    assert.equal(scoreSingleWordAudio(1, null, '   '), 0);
  });
});

/** 真实 /assess 响应里 errors 可能为空，不能把空 errors 当成满分。 */
describe('modelscope 总分融合', () => {
  it('errors 为空时跟随原始分，不再直接给 100', () => {
    assert.equal(combineModelscopeTeachingScore(40, null), 95);
    assert.equal(combineModelscopeTeachingScore(20, null), 34);
  });

  it('转写为空但原始分正常时不会被判 0', () => {
    assert.equal(combineModelscopeTeachingScore(96, null), 100);
  });

  it('原始分低且音素距离大时，错误统计不会把分数抬高', () => {
    assert.ok((combineModelscopeTeachingScore(10, 0) ?? 0) < 50);
  });

  it('没有原始分也没有错误统计时明确返回 null', () => {
    assert.equal(combineModelscopeTeachingScore(null, null), null);
  });
});
