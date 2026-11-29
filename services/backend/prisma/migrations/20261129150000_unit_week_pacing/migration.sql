-- 教材单元周节奏：5 天计划 + 学习者进度
-- 方案要求直接落表、服务端自动推进，不提供手动切天入口。

ALTER TABLE "lesson_sessions"
    ADD COLUMN "unitId" TEXT,
    ADD COLUMN "unitContentVersion" TEXT,
    ADD COLUMN "unitDay" INTEGER;

CREATE INDEX "lesson_sessions_unitId_unitContentVersion_idx"
    ON "lesson_sessions"("unitId", "unitContentVersion");

CREATE TABLE "curriculum_unit_day_plans" (
    "id" TEXT NOT NULL,
    "unitId" TEXT NOT NULL,
    "contentVersion" TEXT NOT NULL,
    "dayIndex" INTEGER NOT NULL,
    "title" TEXT NOT NULL,
    "focusZh" TEXT NOT NULL DEFAULT '',
    "stageSequence" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "wordKeys" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "sentenceIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "grammarIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "curriculum_unit_day_plans_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "curriculum_unit_day_plans_unitId_contentVersion_dayIndex_key"
    ON "curriculum_unit_day_plans"("unitId", "contentVersion", "dayIndex");
CREATE INDEX "curriculum_unit_day_plans_unitId_contentVersion_idx"
    ON "curriculum_unit_day_plans"("unitId", "contentVersion");

CREATE TABLE "learner_unit_progress" (
    "id" TEXT NOT NULL,
    "learnerId" TEXT NOT NULL,
    "unitId" TEXT NOT NULL,
    "contentVersion" TEXT NOT NULL,
    "currentDay" INTEGER NOT NULL DEFAULT 1,
    "lastCompletedDay" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL DEFAULT 'active',
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastCompletedAt" TIMESTAMP(3),
    "completedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "learner_unit_progress_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "learner_unit_progress_learnerId_unitId_key"
    ON "learner_unit_progress"("learnerId", "unitId");
CREATE INDEX "learner_unit_progress_learnerId_status_idx"
    ON "learner_unit_progress"("learnerId", "status");