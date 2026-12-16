-- Downtime credit (2026-12-16): outage windows and the voice seconds each gave interns.
CREATE TABLE `DowntimeWindow` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `guildId` VARCHAR(32) NOT NULL,
    `startAt` DATETIME(3) NOT NULL,
    `endAt` DATETIME(3) NULL,
    `source` VARCHAR(16) NOT NULL,
    `note` TEXT NULL,
    `deleted` BOOLEAN NOT NULL DEFAULT false,
    `createdBy` VARCHAR(80) NULL,
    `updatedBy` VARCHAR(80) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `DowntimeWindow_guildId_startAt_idx`(`guildId`, `startAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `DowntimeCredit` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `windowId` INTEGER NOT NULL,
    `guildId` VARCHAR(32) NOT NULL,
    `userId` VARCHAR(32) NOT NULL,
    `day` VARCHAR(10) NOT NULL,
    `seconds` INTEGER NOT NULL,

    UNIQUE INDEX `DowntimeCredit_windowId_userId_day_key`(`windowId`, `userId`, `day`),
    INDEX `DowntimeCredit_guildId_day_idx`(`guildId`, `day`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `DowntimeCredit` ADD CONSTRAINT `DowntimeCredit_windowId_fkey` FOREIGN KEY (`windowId`) REFERENCES `DowntimeWindow`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
