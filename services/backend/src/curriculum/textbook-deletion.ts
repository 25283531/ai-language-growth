import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

const PRESERVED_DATA_NOTE = [
  '学生的学习证据、评估记录和已完成课堂记录保留',
  '课程知识库分块与教材专属内容会删除',
  '教材音频文件可能仍保留在对象存储中，但数据库引用会随课程单元删除',
];

type TextbookRecord = {
  id: string;
  publisher: string;
  publicationYear: number;
  grade: string;
  title: string | null;
  edition: string | null;
};

type TextbookUnitRecord = {
  id: string;
  unitCode: string;
  title: string;
};

export type TextbookDeletionCounts = {
  textbookUnits: number;
  curriculumUnits: number;
  sessions: number;
  activeSessions: number;
  mappings: number;
  drafts: number;
  versions: number;
  audioClips: number;
  knowledgeChunks: number;
  vocabularyItems: number;
  sentencePatterns: number;
  clozeItems: number;
  expressionTasks: number;
  comprehensionItems: number;
  learningItems: number;
  textbookUnitMappings: number;
};

export type TextbookDeletionPlan = {
  textbook: TextbookRecord;
  units: TextbookUnitRecord[];
  unitIds: string[];
  curriculumUnitIds: string[];
  topicIds: string[];
  sharedTopicIds: string[];
  deletableTopicIds: string[];
  confirmationTitle: string;
  counts: TextbookDeletionCounts;
  mappingsWhere: Prisma.textbook_mappingsWhereInput;
};

export type TextbookDeletionImpact = {
  textbook: TextbookRecord;
  confirmationTitle: string;
  canDelete: boolean;
  requiresEndActiveSessions: boolean;
  blockers: string[];
  warnings: string[];
  counts: TextbookDeletionCounts;
  preserved: string[];
};

export type TextbookDeletionResult = {
  textbook: TextbookRecord;
  deleted: TextbookDeletionCounts;
  endedActiveSessions: number;
  clearedMappings: number;
  archivedLearningItems: number;
  removedLexiconUnitReferences: number;
  warnings: string[];
  preserved: string[];
};

export function textbookDeletionLabel(textbook: Pick<TextbookRecord, 'publisher' | 'publicationYear' | 'grade' | 'title' | 'edition'>): string {
  const title = textbook.title?.trim();
  if (title) return title;
  return `${textbook.publisher} ${textbook.publicationYear} ${textbook.grade}${textbook.edition ? ` ${textbook.edition}` : ''}`.trim();
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

/**
 * 读取整本教材的删除影响。
 *
 * 这是删除前预览和事务内删除共用的唯一口径：先按教材单元定位课程单元，
 * 再按 topic 定位没有外键约束的课程内容；共享 topic 会被标记为阻断项，
 * 避免删除 A 教材时误删仍被 B 教材使用的课程。
 */
export async function buildTextbookDeletionPlan(
  tx: Prisma.TransactionClient,
  textbookId: string,
): Promise<TextbookDeletionPlan | null> {
  const textbook = await tx.textbook_catalogs.findUnique({
    where: { id: textbookId },
    include: {
      units: {
        orderBy: { order: 'asc' },
        select: { id: true, unitCode: true, title: true },
      },
    },
  });
  if (!textbook) return null;

  const unitIds = textbook.units.map((unit) => unit.id);
  const curriculumUnits = unitIds.length
    ? await tx.curriculum_units.findMany({
        where: { textbookUnitId: { in: unitIds } },
        select: { id: true, topicId: true },
      })
    : [];
  const curriculumUnitIds = curriculumUnits.map((unit) => unit.id);
  const topicIds = unique(curriculumUnits.map((unit) => unit.topicId));

  const otherUnits = topicIds.length
    ? await tx.curriculum_units.findMany({
        where: {
          topicId: { in: topicIds },
          ...(curriculumUnitIds.length ? { id: { notIn: curriculumUnitIds } } : {}),
        },
        select: { topicId: true },
      })
    : [];
  const sharedTopicIds = unique(otherUnits.map((unit) => unit.topicId));
  const sharedTopicSet = new Set(sharedTopicIds);
  const deletableTopicIds = topicIds.filter((topicId) => !sharedTopicSet.has(topicId));

  const version = textbook.edition ?? textbook.title ?? '';
  const mappingsWhere: Prisma.textbook_mappingsWhereInput = {
    OR: [
      { textbookId },
      ...(unitIds.length ? [{ currentUnit: { in: unitIds } }] : []),
      { textbookId: null, publisher: textbook.publisher, grade: textbook.grade, version },
    ],
  };
  const draftsWhere: Prisma.curriculum_draftsWhereInput = {
    OR: [
      { textbookId },
      ...(unitIds.length ? [{ textbookUnitId: { in: unitIds } }] : []),
    ],
  };
  const knowledgeWhere: Prisma.curriculum_knowledge_chunksWhereInput | null =
    curriculumUnitIds.length || deletableTopicIds.length
      ? {
          OR: [
            ...(curriculumUnitIds.length ? [{ sourceId: { in: curriculumUnitIds } }] : []),
            ...(deletableTopicIds.length ? [{ topicId: { in: deletableTopicIds } }] : []),
          ],
        }
      : null;
  const unitItemWhere: Prisma.unit_cloze_itemsWhereInput | null =
    curriculumUnitIds.length || deletableTopicIds.length
      ? {
          OR: [
            ...(curriculumUnitIds.length ? [{ unitId: { in: curriculumUnitIds } }] : []),
            ...(deletableTopicIds.length ? [{ topicId: { in: deletableTopicIds } }] : []),
          ],
        }
      : null;
  const expressionWhere: Prisma.unit_expression_tasksWhereInput | null =
    curriculumUnitIds.length || deletableTopicIds.length
      ? {
          OR: [
            ...(curriculumUnitIds.length ? [{ unitId: { in: curriculumUnitIds } }] : []),
            ...(deletableTopicIds.length ? [{ topicId: { in: deletableTopicIds } }] : []),
          ],
        }
      : null;
  const comprehensionWhere: Prisma.unit_comprehension_itemsWhereInput | null =
    curriculumUnitIds.length || deletableTopicIds.length
      ? {
          OR: [
            ...(curriculumUnitIds.length ? [{ unitId: { in: curriculumUnitIds } }] : []),
            ...(deletableTopicIds.length ? [{ topicId: { in: deletableTopicIds } }] : []),
          ],
        }
      : null;

  const [
    sessions,
    activeSessions,
    mappings,
    drafts,
    versions,
    audioClips,
    knowledgeChunks,
    vocabularyItems,
    sentencePatterns,
    clozeItems,
    expressionTasks,
    comprehensionItems,
    learningItems,
    textbookUnitMappings,
  ] = await Promise.all([
    topicIds.length ? tx.lesson_sessions.count({ where: { topicId: { in: topicIds } } }) : 0,
    topicIds.length ? tx.lesson_sessions.count({ where: { topicId: { in: topicIds }, status: 'active' } }) : 0,
    tx.textbook_mappings.count({ where: mappingsWhere }),
    tx.curriculum_drafts.count({ where: draftsWhere }),
    curriculumUnitIds.length ? tx.curriculum_unit_versions.count({ where: { unitId: { in: curriculumUnitIds } } }) : 0,
    curriculumUnitIds.length ? tx.curriculum_audio_clips.count({ where: { unitId: { in: curriculumUnitIds } } }) : 0,
    knowledgeWhere ? tx.curriculum_knowledge_chunks.count({ where: knowledgeWhere }) : 0,
    deletableTopicIds.length ? tx.vocabulary_items.count({ where: { topicId: { in: deletableTopicIds } } }) : 0,
    deletableTopicIds.length ? tx.sentence_patterns.count({ where: { topicId: { in: deletableTopicIds } } }) : 0,
    unitItemWhere ? tx.unit_cloze_items.count({ where: unitItemWhere }) : 0,
    expressionWhere ? tx.unit_expression_tasks.count({ where: expressionWhere }) : 0,
    comprehensionWhere ? tx.unit_comprehension_items.count({ where: comprehensionWhere }) : 0,
    deletableTopicIds.length ? tx.learning_items.count({ where: { topicId: { in: deletableTopicIds } } }) : 0,
    tx.textbook_unit_mappings.count({ where: { textbookId } }),
  ]);

  return {
    textbook: {
      id: textbook.id,
      publisher: textbook.publisher,
      publicationYear: textbook.publicationYear,
      grade: textbook.grade,
      title: textbook.title,
      edition: textbook.edition,
    },
    units: textbook.units,
    unitIds,
    curriculumUnitIds,
    topicIds,
    sharedTopicIds,
    deletableTopicIds,
    confirmationTitle: textbookDeletionLabel(textbook),
    counts: {
      textbookUnits: textbook.units.length,
      curriculumUnits: curriculumUnits.length,
      sessions,
      activeSessions,
      mappings,
      drafts,
      versions,
      audioClips,
      knowledgeChunks,
      vocabularyItems,
      sentencePatterns,
      clozeItems,
      expressionTasks,
      comprehensionItems,
      learningItems,
      textbookUnitMappings,
    },
    mappingsWhere,
  };
}

export function textbookDeletionImpact(plan: TextbookDeletionPlan): TextbookDeletionImpact {
  const blockers = plan.sharedTopicIds.length
    ? [`有 ${plan.sharedTopicIds.length} 个 topic 仍被其他教材单元使用，整本删除会误删共享课程，已阻止。`]
    : [];
  const warnings = [
    ...(plan.counts.activeSessions ? [`将结束 ${plan.counts.activeSessions} 个进行中的课堂；课堂历史和学习证据保留。`] : []),
    ...(plan.counts.mappings ? [`将清除 ${plan.counts.mappings} 个学生当前教材选择；学习历史保留，下次可重新选择教材。`] : []),
    ...(plan.counts.drafts ? [`将删除 ${plan.counts.drafts} 个与该教材绑定的课程草稿及审核记录。`] : []),
  ];
  return {
    textbook: plan.textbook,
    confirmationTitle: plan.confirmationTitle,
    canDelete: blockers.length === 0,
    requiresEndActiveSessions: plan.counts.activeSessions > 0,
    blockers,
    warnings,
    counts: plan.counts,
    preserved: PRESERVED_DATA_NOTE,
  };
}

/**
 * 在事务内执行整本教材删除。
 *
 * 删除范围：教材目录、教材单元、已发布课程单元（级联版本和音频引用）、
 * 课程草稿、教材专属题目/词汇/句型/知识库分块、学生当前教材映射。
 * 保留范围：lesson_sessions、interaction_events、assessment_records、
 * learning_evidence、review_schedules 等学习历史；仅把进行中课堂标记为结束，
 * 并把对应 learning_items 归档而不是删除。
 */
export async function deleteTextbookContent(
  tx: Prisma.TransactionClient,
  plan: TextbookDeletionPlan,
  options: { endActiveSessions: boolean },
): Promise<TextbookDeletionResult> {
  if (plan.sharedTopicIds.length) {
    throw new ConflictException({
      message: '该教材存在被其他教材单元共享的 topic，不能整本删除',
      sharedTopicIds: plan.sharedTopicIds,
    });
  }
  if (plan.counts.activeSessions > 0 && !options.endActiveSessions) {
    throw new ConflictException({
      message: `该教材还有 ${plan.counts.activeSessions} 个进行中的课堂，请确认结束后再删除`,
      activeSessionCount: plan.counts.activeSessions,
    });
  }

  const ended = plan.topicIds.length
    ? await tx.lesson_sessions.updateMany({
        where: { topicId: { in: plan.topicIds }, status: 'active' },
        data: {
          status: 'finished',
          finishedAt: new Date(),
          currentActivityId: null,
          currentReviewScheduleId: null,
        },
      })
    : { count: 0 };
  if (ended.count !== plan.counts.activeSessions) {
    throw new ConflictException('课堂状态已变化，请刷新删除影响后重试');
  }

  if (plan.curriculumUnitIds.length || plan.deletableTopicIds.length) {
    await tx.curriculum_knowledge_chunks.deleteMany({
      where: {
        OR: [
          ...(plan.curriculumUnitIds.length ? [{ sourceId: { in: plan.curriculumUnitIds } }] : []),
          ...(plan.deletableTopicIds.length ? [{ topicId: { in: plan.deletableTopicIds } }] : []),
        ],
      },
    });
  }

  if (plan.curriculumUnitIds.length || plan.deletableTopicIds.length) {
    const scope = {
      OR: [
        ...(plan.curriculumUnitIds.length ? [{ unitId: { in: plan.curriculumUnitIds } }] : []),
        ...(plan.deletableTopicIds.length ? [{ topicId: { in: plan.deletableTopicIds } }] : []),
      ],
    };
    await tx.unit_cloze_items.deleteMany({ where: scope });
    await tx.unit_expression_tasks.deleteMany({ where: scope });
    await tx.unit_comprehension_items.deleteMany({ where: scope });
  }

  if (plan.deletableTopicIds.length) {
    await tx.vocabulary_items.deleteMany({ where: { topicId: { in: plan.deletableTopicIds } } });
    await tx.sentence_patterns.deleteMany({ where: { topicId: { in: plan.deletableTopicIds } } });
  }

  const archivedByTopic = plan.deletableTopicIds.length
    ? await tx.learning_items.updateMany({
        where: { topicId: { in: plan.deletableTopicIds } },
        data: { reviewStatus: 'archived' },
      })
    : { count: 0 };
  let archivedByUnit = 0;
  for (const unitId of plan.unitIds) {
    const archived = await tx.learning_items.updateMany({
      where: { itemType: 'curriculum_activity', refId: { startsWith: `${unitId}:` }, reviewStatus: { not: 'archived' } },
      data: { reviewStatus: 'archived' },
    });
    archivedByUnit += archived.count;
  }

  await tx.curriculum_drafts.deleteMany({
    where: {
      OR: [
        { textbookId: plan.textbook.id },
        ...(plan.unitIds.length ? [{ textbookUnitId: { in: plan.unitIds } }] : []),
      ],
    },
  });

  const clearedMappings = await tx.textbook_mappings.deleteMany({ where: plan.mappingsWhere });

  if (plan.curriculumUnitIds.length) {
    await tx.curriculum_units.deleteMany({
      where: {
        id: { in: plan.curriculumUnitIds },
        ...(plan.unitIds.length ? { textbookUnitId: { in: plan.unitIds } } : {}),
      },
    });
  }

  let removedLexiconUnitReferences = 0;
  for (const unitId of plan.unitIds) {
    removedLexiconUnitReferences += await tx.$executeRaw`
      UPDATE "lexicon_entries"
      SET "textbookUnitIds" = array_remove("textbookUnitIds", ${unitId})
      WHERE ${unitId} = ANY("textbookUnitIds")
    `;
  }

  const deletedTextbook = await tx.textbook_catalogs.deleteMany({ where: { id: plan.textbook.id } });
  if (deletedTextbook.count !== 1) {
    throw new ConflictException('教材已被其他管理员删除，请刷新后重试');
  }

  return {
    textbook: plan.textbook,
    deleted: plan.counts,
    endedActiveSessions: ended.count,
    clearedMappings: clearedMappings.count,
    archivedLearningItems: archivedByTopic.count + archivedByUnit,
    removedLexiconUnitReferences,
    warnings: [
      ...(ended.count ? [`已结束 ${ended.count} 个进行中的课堂，学习历史保留。`] : []),
      ...(clearedMappings.count ? [`已清除 ${clearedMappings.count} 个学生当前教材选择。`] : []),
    ],
    preserved: PRESERVED_DATA_NOTE,
  };
}
