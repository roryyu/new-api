/**
 * The SystemPerformanceCheck relay middleware.
 *
 * 过载标记在采样侧完成（`SystemMonitorService` 的连续采样）；这里只按当前阈值
 * 复核并拒绝。`/v1/messages` 是 Anthropic 协议端点，返回 Claude 错误形状，
 * 其余 relay 端点返回 OpenAI 错误形状，与 the original implementation 的分组判断一致。
 */

import type { NextFunction, Request, Response } from 'express';

import { newErrorWithStatusCode, type ErrorCode } from '../relaykit/types/error';
import type { SystemMonitorService } from '../service/system-monitor';

export function createSystemPerformanceCheck(monitor: SystemMonitorService): (req: Request, res: Response, next: NextFunction) => void {
  return (req, res, next) => {
    // The original implementation 以路径前缀区分两种形状，检查本身对两种分支是同一段逻辑。
    const overload = monitor.checkSystemOverload();
    if (overload === null) {
      next();
      return;
    }
    // The original implementation: types.NewErrorWithStatusCode(overload, types.ErrorCode(overload.Code), 503)。
    // The original implementation 的 ErrorCode 是 string 类型别名，接受哨兵的临时码；这里的联合类型
    // 做同样的宽化。
    const error = newErrorWithStatusCode(overload, overload.code as ErrorCode, 503);
    if (req.path.startsWith('/v1/messages')) {
      res.status(503).json({ error: error.toClaudeError() });
      return;
    }
    res.status(503).json({ error: error.toOpenAiError() });
  };
}
