import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CurriculumAdminController } from '../src/curriculum/curriculum-admin.controller.ts';

const textbookId = '11111111-1111-4111-8111-111111111111';
const unitId = '22222222-2222-4222-8222-222222222222';
const curriculumUnitId = '33333333-3333-4333-8333-333333333333';
const topicId = 'topic-test-textbook';

function setup(options: { activeSessions?: number; sharedTopic?: boolean; missingTextbook?: boolean } = {}) {
  const calls: Array<{ model: string; action: string; args?: unknown }> = [];
  const record = (model: string, action: string, args?: unknown) => calls.push({ model, action, args });
  let curriculumFindManyCalls = 0;

  const tx = {
    textbook_catalogs: {
      findUnique: async () => {
        record('textbook_catalogs', 'findUnique');
        if (options.missingTextbook) return null;
        return {
          id: textbookId,
          publisher: '外研社',
          publicationYear: 2026,
          grade: '六年级上册',
          title: '测试教材',
          edition: '三年级起点',
          units: [{ id: unitId, unitCode: 'U01', title: 'Unit 1' }],
        };
      },
      deleteMany: async (args: unknown) => { record('textbook_catalogs', 'deleteMany', args); return { count: 1 }; },
    },
    curriculum_units: {
      findMany: async (args: unknown) => {
        record('curriculum_units', 'findMany', args);
        curriculumFindManyCalls += 1;
        if (curriculumFindManyCalls === 1) return [{ id: curriculumUnitId, topicId }];
        return options.sharedTopic ? [{ topicId }] : [];
      },
      deleteMany: async (args: unknown) => { record('curriculum_units', 'deleteMany', args); return { count: 1 }; },
    },
    lesson_sessions: {
      count: async (args: { where?: { status?: string } }) => {
        record('lesson_sessions', 'count', args);
        return args.where?.status === 'active' ? options.activeSessions ?? 0 : 5;
      },
      updateMany: async (args: unknown) => { record('lesson_sessions', 'updateMany', args); return { count: options.activeSessions ?? 0 }; },
    },
    textbook_mappings: {
      count: async (args: unknown) => { record('textbook_mappings', 'count', args); return 1; },
      deleteMany: async (args: unknown) => { record('textbook_mappings', 'deleteMany', args); return { count: 1 }; },
    },
    curriculum_drafts: {
      count: async (args: unknown) => { record('curriculum_drafts', 'count', args); return 2; },
      deleteMany: async (args: unknown) => { record('curriculum_drafts', 'deleteMany', args); return { count: 2 }; },
    },
    curriculum_unit_versions: {
      count: async (args: unknown) => { record('curriculum_unit_versions', 'count', args); return 3; },
    },
    curriculum_audio_clips: {
      count: async (args: unknown) => { record('curriculum_audio_clips', 'count', args); return 10; },
    },
    curriculum_knowledge_chunks: {
      count: async (args: unknown) => { record('curriculum_knowledge_chunks', 'count', args); return 4; },
      deleteMany: async (args: unknown) => { record('curriculum_knowledge_chunks', 'deleteMany', args); return { count: 4 }; },
    },
    vocabulary_items: {
      count: async (args: unknown) => { record('vocabulary_items', 'count', args); return 8; },
      deleteMany: async (args: unknown) => { record('vocabulary_items', 'deleteMany', args); return { count: 8 }; },
    },
    sentence_patterns: {
      count: async (args: unknown) => { record('sentence_patterns', 'count', args); return 1; },
      deleteMany: async (args: unknown) => { record('sentence_patterns', 'deleteMany', args); return { count: 1 }; },
    },
    unit_cloze_items: {
      count: async (args: unknown) => { record('unit_cloze_items', 'count', args); return 2; },
      deleteMany: async (args: unknown) => { record('unit_cloze_items', 'deleteMany', args); return { count: 2 }; },
    },
    unit_expression_tasks: {
      count: async (args: unknown) => { record('unit_expression_tasks', 'count', args); return 1; },
      deleteMany: async (args: unknown) => { record('unit_expression_tasks', 'deleteMany', args); return { count: 1 }; },
    },
    unit_comprehension_items: {
      count: async (args: unknown) => { record('unit_comprehension_items', 'count', args); return 2; },
      deleteMany: async (args: unknown) => { record('unit_comprehension_items', 'deleteMany', args); return { count: 2 }; },
    },
    learning_items: {
      count: async (args: unknown) => { record('learning_items', 'count', args); return 6; },
      updateMany: async (args: unknown) => { record('learning_items', 'updateMany', args); return { count: 2 }; },
    },
    textbook_unit_mappings: {
      count: async (args: unknown) => { record('textbook_unit_mappings', 'count', args); return 1; },
    },
    $executeRaw: async (...args: unknown[]) => { record('$executeRaw', 'execute', args); return 1; },
  };

  const prisma = {
    $transaction: async (callback: (client: typeof tx) => unknown) => callback(tx),
  };
  const auth = { resolveRequest: () => 'admin-test' };
  const controller = new CurriculumAdminController(prisma as never, {} as never, {} as never, {} as never, auth as never);
  return { controller, calls, tx, auth };
}

describe('DELETE 整本教材', () => {
  it('要求管理员鉴权', async () => {
    const { controller, auth } = setup();
    auth.resolveRequest = () => { throw new Error('unauthorized'); };
    await assert.rejects(
      controller.deleteTextbook(undefined, textbookId, { confirmTitle: '测试教材', endActiveSessions: true }),
      /unauthorized/,
    );
  });

  it('预览返回删除范围、进行中课堂和保留说明', async () => {
    const { controller } = setup({ activeSessions: 2 });
    const impact = await controller.getTextbookDeletionImpact('cookie', textbookId);
    assert.equal(impact.confirmationTitle, '测试教材');
    assert.equal(impact.canDelete, true);
    assert.equal(impact.requiresEndActiveSessions, true);
    assert.equal(impact.counts.curriculumUnits, 1);
    assert.equal(impact.counts.activeSessions, 2);
    assert.equal(impact.counts.audioClips, 10);
    assert.ok(impact.warnings.some((warning) => warning.includes('进行中的课堂')));
    assert.ok(impact.preserved.some((item) => item.includes('学习证据')));
  });

  it('确认名称不一致或进行中课堂未确认时拒绝且不删除', async () => {
    const wrong = setup({ activeSessions: 2 });
    await assert.rejects(
      wrong.controller.deleteTextbook('cookie', textbookId, { confirmTitle: '错误教材名', endActiveSessions: true }),
      /确认名称不一致/,
    );
    assert.ok(!wrong.calls.some((call) => call.action === 'deleteMany'));

    const active = setup({ activeSessions: 2 });
    await assert.rejects(
      active.controller.deleteTextbook('cookie', textbookId, { confirmTitle: '测试教材', endActiveSessions: false }),
      /进行中的课堂/,
    );
    assert.ok(!active.calls.some((call) => call.action === 'deleteMany'));
  });

  it('共享 topic 被阻断，避免误删其他教材课程', async () => {
    const { controller, calls } = setup({ sharedTopic: true });
    await assert.rejects(
      controller.deleteTextbook('cookie', textbookId, { confirmTitle: '测试教材', endActiveSessions: true }),
      /共享/,
    );
    assert.ok(!calls.some((call) => call.action === 'deleteMany'));
  });

  it('事务内结束课堂、清理专属内容、保留学习历史并删除教材', async () => {
    const { controller, calls } = setup({ activeSessions: 2 });
    const result = await controller.deleteTextbook('cookie', textbookId, { confirmTitle: '测试教材', endActiveSessions: true });

    assert.equal(result.endedActiveSessions, 2);
    assert.equal(result.clearedMappings, 1);
    assert.equal(result.deleted.curriculumUnits, 1);
    assert.equal(result.deleted.audioClips, 10);
    assert.ok(result.archivedLearningItems > 0);

    const sessionUpdate = calls.find((call) => call.model === 'lesson_sessions' && call.action === 'updateMany');
    assert.equal((sessionUpdate?.args as { data: { status: string } }).data.status, 'finished');
    assert.ok(calls.some((call) => call.model === 'curriculum_knowledge_chunks' && call.action === 'deleteMany'));
    assert.ok(calls.some((call) => call.model === 'vocabulary_items' && call.action === 'deleteMany'));
    assert.ok(calls.some((call) => call.model === 'textbook_mappings' && call.action === 'deleteMany'));
    assert.ok(calls.some((call) => call.model === 'curriculum_drafts' && call.action === 'deleteMany'));
    assert.ok(calls.some((call) => call.model === 'curriculum_units' && call.action === 'deleteMany'));
    assert.ok(calls.some((call) => call.model === 'textbook_catalogs' && call.action === 'deleteMany'));
    assert.ok(calls.some((call) => call.model === 'learning_items' && call.action === 'updateMany'));
  });

  it('教材不存在时返回 404 语义错误', async () => {
    const { controller } = setup({ missingTextbook: true });
    await assert.rejects(controller.getTextbookDeletionImpact('cookie', textbookId), /教材不存在/);
  });
});
