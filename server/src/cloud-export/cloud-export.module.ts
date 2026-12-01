/**
 * 云导出模块（C1 最小纵切的服务端一侧）。
 *
 * 说明两点实现取舍：
 * 1. 控制器集合在**模块加载时**按 profile 计算：云 profile 下开发登录控制器完全不注册，
 *    路由表里就没有这条路径（不是「注册了再拒绝」）。
 * 2. 依赖只用已有的全局 PrismaModule + ConfigService，不新引入队列/缓存中间件：
 *    C1 的执行体是「API 入队 → Worker 按 jobId 执行」，隔离手段是 DB 行状态 + 租约，
 *    这样并发、重启、重复完成都能在数据库层收敛。
 */

import { Module } from '@nestjs/common';

import { isCloudProfile } from '../common/config/server-profile';
import { CloudExportController } from './cloud-export.controller';
import { CloudExportDevController } from './cloud-export.dev.controller';
import { CloudExportPublicController } from './cloud-export.public.controller';
import { CloudExportRepository } from './cloud-export.repository';
import { CloudExportService } from './cloud-export.service';

const DEV_CONTROLLERS = isCloudProfile(process.env) ? [] : [CloudExportDevController];

@Module({
  controllers: [CloudExportPublicController, CloudExportController, ...DEV_CONTROLLERS],
  providers: [CloudExportRepository, CloudExportService],
  exports: [CloudExportRepository, CloudExportService],
})
export class CloudExportModule {}
