import { Global, Module } from '@nestjs/common';
import { MetricsController } from './metrics.controller.js';
import { MetricsService } from './metrics.service.js';
import { StateMetrics } from './state-metrics.js';

@Global()
@Module({
  controllers: [MetricsController],
  providers: [MetricsService, StateMetrics],
  exports: [MetricsService],
})
export class MetricsModule {}
